#!/usr/bin/env node
// Headless FE smoke harness — the RUNTIME layer of the app.js modularization
// net. Boots a fully ISOLATED server (own port, throwaway state/workspaces
// dirs, ALL outbound Slack/Linear tokens blanked so it can never
// compete with the live :3777 server), drives it in headless Chrome, and
// asserts the app actually loads and every major subsystem comes up. Run after
// every refactor step: a missing import surfaces as a console ReferenceError or
// a failed interaction.
//
// Usage: node scripts/probe-fe-smoke.mjs [--keep] [--verbose]
//   --keep     leave the server + temp dirs running (debug)
//   --verbose  print every console message from the page
// Env: CHROME_PATH overrides the Chrome executable.
// Exit 0 = all checks pass; 1 = any check failed or a console error occurred.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, launchBrowser, reportChecks, spawnProbeServer, tmpDir, waitForProbeServer } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
const VERBOSE = argv.includes("--verbose");

// Console messages matching these are pre-existing benign noise, not regressions.
// The generic "Failed to load resource" 404 message is allowed here because
// real bad responses are detected precisely (by URL) via the response listener
// below — so a mistyped module path still fails, but the favicon 404 doesn't.
const ALLOWED_CONSOLE = [
  /favicon\.ico/i,
  /Failed to load resource: the server responded with a status of 404/i,
];

function escapeProcessMatch(value) {
  return String(value).replace(/[\\.^$|?*+()[\]{}]/g, "\\$&");
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server did not become ready at ${url} within ${timeoutMs}ms`);
}

// Clear + type into an inline title editor, WAITING for it to actually hold
// focus first. The app restores focus to that input asynchronously (the
// renderWindows capture+restore, and the dblclick handler's own focus), so
// puppeteer's focus-then-type-immediately raced it: when the first keydown
// landed before the restore, Chrome delivered it to the body and the probe
// silently committed a truncated name — the model persisted "blclick Name",
// the wait for the full title then timed out, and the run went red with no
// product bug behind it (~40% of runs, 2026-07-24). Waiting is also the
// stronger assertion: it pins the focus-restore invariant instead of merely
// checking that some input exists.
async function typeInTitleInput(page, selector, text) {
  await page.waitForFunction(
    (sel) => document.activeElement === document.querySelector(sel),
    { timeout: 4000 },
    selector,
  );
  await page.evaluate((sel) => {
    document.querySelector(sel).value = "";
  }, selector);
  await page.type(selector, text);
}

function mkTemp() {
  const base = tmpDir("smoke", { reap: true, keep: KEEP });
  const files = path.join(base, "files");
  const state = path.join(base, "state");
  const workspaces = path.join(base, "workspaces");
  const reports = path.join(base, "reports");
  const project = path.join(base, "project");
  fs.mkdirSync(files, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(workspaces, { recursive: true });
  fs.mkdirSync(reports, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  // A subdir + a file under the default project dir so the dir-pick mode can
  // prove it lists the folder but hides the file.
  fs.mkdirSync(path.join(project, "subdir"), { recursive: true });
  fs.writeFileSync(path.join(project, "note.txt"), "x");
  // A sample markdown file to open as a file window.
  fs.writeFileSync(
    path.join(files, "sample.md"),
    "# Smoke Sample\n\nA file-window smoke document. Marker: ZSAMPLE42.\n",
  );
  // A second file added mid-edit to prove a background fresh-file delta doesn't
  // steal focus from an in-progress window-title rename.
  fs.writeFileSync(path.join(files, "renametest.md"), "# Rename focus probe ZRENAME\n");
  // A TALL markdown file so its window body actually scrolls — the
  // scroll-position-across-workspace-switch regression test needs a scrollable doc.
  fs.writeFileSync(
    path.join(files, "tall.md"),
    "# Tall Doc ZTALL\n\n" +
      Array.from({ length: 200 }, (_, i) => `Paragraph ${i}: long-doc scroll content for the smoke probe.`).join("\n\n") +
      "\n",
  );
  // A seeded request so the requests console has a real list row AND a rendered
  // detail pane (thread + composer) to tab between. Status "complete" is
  // terminal — the boot reconcile can never turn it into an agent run.
  fs.mkdirSync(path.join(state, "requests"), { recursive: true });
  fs.writeFileSync(
    path.join(state, "requests", "req_smoke1.json"),
    JSON.stringify(
      {
        id: "req_smoke1",
        title: "Smoke seeded request ZREQ1",
        kind: "feature",
        status: "complete",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        thread: [
          {
            id: "t1",
            role: "user",
            text: "Seeded request body for the requests-console smoke checks.",
            at: "2026-01-01T00:00:00.000Z",
          },
        ],
        runs: [],
      },
      null,
      2,
    ),
  );
  return { base, files, state, workspaces, reports, project };
}

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const tag = ok ? "✓" : "✗";
  process.stdout.write(`  ${tag} ${name}${detail ? "  — " + detail : ""}\n`);
}

async function main() {
  const tmp = mkTemp();
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;

  const env = {
    ...process.env,
    PORT: String(port),
    REPORT_VIEWER_STATE_DIR: tmp.state,
    REPORT_VIEWER_WORKSPACES_DIR: tmp.workspaces,
    REPORT_VIEWER_WORKTREES_ROOT: path.join(tmp.state, "worktrees"),
    // Isolate the report watcher to a throwaway dir — never the user's real
    // ~/src/reports (live agents writing there would fire spurious deltas).
    REPORTS_DIR: tmp.reports,
    // Isolate the default project dir (the base/worktree terminal dir and the
    // picker's start, /api/config.defaultDir) to a throwaway one (not a git
    // repo, so worktree resolution fails open to this dir) — keeps spawns out
    // of a real project dir an .env.local line may name.
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: tmp.project,
    // The ticket-worktrees plugin on, as the owner runs it (3.12): the
    // per-ticket buttons and the popup's repo row (no worktree in tmp.project,
    // so a ticket terminal starts in the base dir).
    REPORT_VIEWER_TICKET_WORKTREES: "1",
    // No Linear workspace slug (phase 1 increment 1.6), whatever .env.local
    // says: the links the server builds stay slug-less, so the Inbox copy of a
    // URL-less notification and a bare pasted ticket ID are deterministic.
    LINEAR_WORKSPACE: "",
    REPORT_VIEWER_FILE_ROOTS: `${tmp.base}:${os.tmpdir()}:${os.homedir()}`,
    // WAKE task system: on + its _test seam (drives hot-lane events without a real
    // agent) so the FE hot strip + modal popup + a verb round-trip are exercised.
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1",
    // Keep OS-native notifications quiet during the probe.
    REPORT_VIEWER_NOTIF_OS: "0",
    // Drive system cards via /api/notifications/_test/system (watchdog FE check).
    REPORT_VIEWER_NOTIF_TEST: "1",
    // Seed Plan so "/" search can jump a foreign blocker without a Linear token.
    REPORT_VIEWER_LINEAR_PLAN_TEST: "1",
    REPORT_VIEWER_LINEAR_INBOX_TEST: "1",
    // The owner flags and the live Codex usage read, blanked like
    // bootProbeServer's defaults (phase 0 increment 0.8): a shell (or, for the
    // usage read, a .env.local line) that still sets one must not reach this
    // server, and the canonical spelling is dropped (undefined: unset) so the
    // child sees only this one.
    REPORT_VIEWER_REVIEWS_CODEX_BYPASS: "",
    REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO: "",
    REPORT_VIEWER_CODEX_LIVE_USAGE: "",
    SCRIPTORIUM_REVIEWS_CODEX_BYPASS: undefined,
    SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: undefined,
    SCRIPTORIUM_CODEX_LIVE_USAGE: undefined,
    // The requests console ON, explicitly (phase 0 increment 0.9: an owner
    // opt-in, off on any server without it): this page seeds a request and
    // drives #requestsView. The canonical spelling only; G8 renders the off arm.
    SCRIPTORIUM_REQUESTS: "1",
    REPORT_VIEWER_REQUESTS: undefined,
    // The usage plugin ON by its own row (phase 3 increment 3.9): its client
    // starts the bar the page's fixture /api/usage fills (no provider feature,
    // so the server reads no account).
    SCRIPTORIUM_PLUGIN_USAGE: "1",
    // The window-descriptions plugin OFF, whatever a shell or .env.local says
    // (phase 3 increment 3.14): E1c renders its off arm.
    REPORT_VIEWER_WINDOW_DESCRIPTIONS: "0",
    SCRIPTORIUM_WINDOW_DESCRIPTIONS: undefined,
    // The pr-reviews plugin OFF, whatever a shell or .env.local says (phase 3
    // increment 3.16): its client never loads here, and the Reviews block below
    // renders its off arm (probe-reviews-page-browser drives the page on).
    REPORT_VIEWER_PR_REVIEWS: "0",
    SCRIPTORIUM_PR_REVIEWS: undefined,
    // A probe instance (phase 1 increment 1.3) whatever the shell exports, in
    // one spelling: G7 pins the instance pill hidden on this page.
    SCRIPTORIUM_MODE: "probe",
    REPORT_VIEWER_MODE: undefined,
  };

  process.stdout.write(`\nFE smoke  (port ${port}, tmp ${tmp.base})\n`);
  // probe-lib spawn: tmp.base rides in argv (pkill -f <tmp> now matches the
  // server too), plus the exit hook + orphan guard unless --keep.
  const server = spawnProbeServer({ dir: tmp.base, cwd: ROOT, env, keep: KEEP });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  let serverExited = null;
  server.on("exit", (code, sig) => (serverExited = sig || code));

  let browser;
  const consoleErrors = [];
  const badResponses = [];
  const sameOriginPaths = [];
  let cleanupComplete = false;
  let preserveOnExit = KEEP;
  const tempProcessPattern = escapeProcessMatch(tmp.base);

  // process.exit() only permits synchronous cleanup. Keep this as a backstop
  // for harness crashes and signals so neither the server nor a detached
  // ptyhost can survive with this run's throwaway state. The escaped temp path
  // is passed as its own argv entry; it can never target the live state dir.
  const emergencyCleanup = () => {
    if (cleanupComplete || preserveOnExit) return;
    try { browser?.process()?.kill("SIGKILL"); } catch { /* already gone */ }
    try { server.kill("SIGKILL"); } catch { /* already gone */ }
    try { spawnSync("pkill", ["-f", tempProcessPattern], { stdio: "ignore" }); } catch { /* unavailable */ }
    try { fs.rmSync(tmp.base, { recursive: true, force: true }); } catch { /* ignore */ }
    cleanupComplete = true;
  };
  process.once("exit", emergencyCleanup);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      preserveOnExit = false;
      emergencyCleanup();
      process.exit(128 + (os.constants.signals[signal] || 1));
    });
  }

  const cleanup = async () => {
    if (browser) await browser.close().catch(() => {});
    if (!KEEP) {
      server.kill("SIGKILL");
      // Ptyhost daemons deliberately outlive their server (capture-durability
      // contract), so killing the server STRANDS every daemon this run spawned
      // — the 2026-07-06 incident: ~80 smoke runs leaked 240 daemons, ~9GB RSS,
      // and exhausted the ~511-pty system table (breaking new terminal spawns
      // app-wide). Their argv embeds this run's unique tmp dir; pkill by that
      // (probe-lib's backstop pattern — can never match the live sessions).
      await new Promise((resolve) => {
        const pkill = spawn("pkill", ["-f", tempProcessPattern], { stdio: "ignore" });
        pkill.on("exit", resolve);
        pkill.on("error", resolve);
      });
      try { fs.rmSync(tmp.base, { recursive: true, force: true }); } catch { /* ignore */ }
      cleanupComplete = true;
    } else {
      process.stdout.write(`\n[--keep] server pid ${server.pid} on ${url}; tmp ${tmp.base}\n`);
    }
  };

  try {
    // Its OWN listen line first: a 200 from another process is not a boot.
    await waitForProbeServer(server);
    await waitForHttp(`${url}/api/config`, 15000);
    if (serverExited !== null) throw new Error(`server exited early (${serverExited}):\n${serverLog}`);

    browser = await launchBrowser({
      // Profile under tmp.base: Chrome's argv names the dir, so the orphan
      // guard / pkill -f <tmp> end it if this probe is SIGKILLed mid-test.
      // --keep leaves tmp.base unregistered: Chrome gets its own reaped dir.
      dir: KEEP ? undefined : tmp.base,
      headless: true,
      // NO --disable-gpu: the REPORT_VIEWER_WEBGL=1 variant needs a GL context
      // (SwiftShader/ANGLE suffices); the DOM-renderer checks don't care.
      // No smooth scrolling (a CI runner animates `scroll-behavior: smooth`):
      // the doc-scroll checks set scrollTop and read it back at once.
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-smooth-scrolling"],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    const isAllowed = (t) => ALLOWED_CONSOLE.some((re) => re.test(t));
    page.on("console", (msg) => {
      const t = msg.text();
      if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${t}\n`);
      if (msg.type() === "error" && !isAllowed(t)) consoleErrors.push(t);
    });
    page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${err.message}`));
    // The page aborts a superseded Linear poll itself (core/latest.js in the
    // linear plugin's widgets/linear.js): that cancel is no failure.
    const abortedByPage = (u, f) =>
      f?.errorText === "net::ERR_ABORTED" && new URL(u).pathname === "/api/linear/notifications";
    page.on("requestfailed", (req) => {
      const f = req.failure();
      const u = req.url();
      if (u.startsWith(url) && !isAllowed(u) && !abortedByPage(u, f)) consoleErrors.push(`requestfailed: ${u} (${f && f.errorText})`);
    });
    // Precise bad-response detector: any same-origin >=400 that isn't the
    // favicon. This is what actually catches a mistyped module path (a 404 on
    // /js/foo.js) once we start splitting files.
    page.on("response", (resp) => {
      const u = resp.url();
      const s = resp.status();
      if (u.startsWith(url)) sameOriginPaths.push(new URL(u).pathname);
      if (u.startsWith(url) && s >= 400 && !/favicon\.ico/i.test(u)) {
        badResponses.push(`${s} ${u.slice(url.length) || "/"}`);
      }
    });

    // Keep the usage widget deterministic and credential-free. The FE still
    // exercises its real polling/render path; only this one response is held in
    // page memory so the smoke never consults a developer's Claude/Codex account.
    const usageReset = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
    await page.evaluateOnNewDocument(
      (fixture) => {
        const originalFetch = window.fetch.bind(window);
        window.__usageFixture = fixture;
        window.fetch = (input, init) => {
          const raw = typeof input === "string" ? input : input?.url;
          const requestUrl = raw ? new URL(raw, window.location.href) : null;
          if (requestUrl?.pathname === "/api/usage") {
            return Promise.resolve(
              new Response(JSON.stringify(window.__usageFixture), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return originalFetch(input, init);
        };
      },
      {
        codex: {
          fiveHour: { pct: 4, resetsAt: usageReset },
          weekly: { pct: 19, resetsAt: usageReset },
          credits: {
            pct: 33,
            used: 13200.5,
            limit: 40000,
            currency: null,
            resetsAt: usageReset,
          },
        },
        claude: {
          fiveHour: { pct: 7, resetsAt: usageReset },
          weekly: { pct: 41, resetsAt: usageReset },
          credits: {
            pct: 25,
            used: 1234.5,
            limit: 5000,
            currency: "USD",
            resetsAt: null,
          },
          cost: { total: 2000, workspace: 100 },
        },
        cursor: {
          included: {
            pct: 24,
            used: 300,
            limit: 1250,
            currency: "USD",
            resetsAt: usageReset,
          },
          extra: {
            pct: 3,
            used: 30,
            limit: 1000,
            currency: "USD",
            resetsAt: usageReset,
            pool: "team",
          },
          cap: {
            pct: 60,
            used: 600,
            limit: 1000,
            currency: "USD",
            resetsAt: usageReset,
            pool: "team",
          },
        },
      },
    );

    // Track the page's live sockets by path, so a check can deliver a synthetic
    // server frame through the real FE message path: a `wake` source card the
    // isolated server never mints by itself, or a past-due sleeper the store
    // would surface before the strip could paint it. Transparent otherwise.
    await page.evaluateOnNewDocument(() => {
      const NativeWebSocket = window.WebSocket;
      window.__smokeSockets = {};
      function TrackedWebSocket(socketUrl, protocols) {
        const socket = protocols === undefined
          ? new NativeWebSocket(socketUrl)
          : new NativeWebSocket(socketUrl, protocols);
        try {
          window.__smokeSockets[new URL(String(socketUrl), window.location.href).pathname] = socket;
        } catch { /* untracked */ }
        return socket;
      }
      Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket);
      TrackedWebSocket.prototype = NativeWebSocket.prototype;
      Object.defineProperty(window, "WebSocket", {
        configurable: true,
        writable: true,
        value: TrackedWebSocket,
      });
    });

    // Every reportError/reportNotice (core/persistence.js) the page announces,
    // so E1b can prove neutral status text never becomes one.
    await page.evaluateOnNewDocument(() => {
      window.__appMessages = [];
      for (const type of ["app:error", "app:notice"]) {
        window.addEventListener(type, (event) => window.__appMessages.push({ type, ...event.detail }));
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Fire a leader chord (`,` then a second key) DETERMINISTICALLY. The main
    // router gates the leader on `if (typing) return` — focus in an INPUT blocks
    // the `,`. Tests used `document.body.focus()` to escape a just-closed popup's
    // input, but body isn't focusable by default so focus sometimes stayed on
    // the input and the `,` was swallowed (the intermittent leader-chord flake).
    // Blur the active element (reliably moves focus to <body>), press `,`, then
    // WAIT for the leader to actually arm — startLeader() sets #status to exactly
    // "," — before sending the second key, so we never race the arming.
    const leaderChord = async (secondKey) => {
      await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
      await page.keyboard.press(",");
      await page.waitForFunction("document.querySelector('#status')?.textContent === ','", { timeout: 3000 });
      await page.keyboard.press(secondKey);
    };
    // Fire a BARE command key (the former `,x` feature chords now dispatch as a
    // single key in normal mode). Focus the keyboard sink so the key routes
    // through the global normal-mode dispatcher (it is not an input, so the
    // `typing` gate is clear), mirroring the proven gg/G jump-key path. Works
    // both to OPEN a surface from the main page and to toggle one shut from
    // inside it (the overlay's own router sees the key while it is open).
    const bareCommand = async (key) => {
      await page.evaluate(() => {
        const a = document.activeElement;
        if (a && a.blur && a !== document.querySelector("#keyboardSink")) a.blur();
        document.querySelector("#keyboardSink")?.focus();
      });
      await page.keyboard.press(key);
    };
    // Force the embedded-browser overlay closed. While it's open the global
    // keydown router returns early (it owns the keyboard), so a leftover overlay
    // from a failed step would swallow every later chord/click — the cascade that
    // turned one flaky test into three. Idempotent; safe to call as a guard.
    const ensureToolFrameClosed = async () => {
      await page.evaluate(() => {
        const o = document.querySelector("#toolFrameOverlay");
        if (o && !o.hidden) document.querySelector("#toolFrameCloseButton")?.click();
      });
      await page.waitForFunction("document.querySelector('#toolFrameOverlay')?.hidden !== false", { timeout: 3000 }).catch(() => {});
    };

    // B — workspaces projection channel comes up
    try {
      await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
      record("workspaces channel ready (window.__workspaces.ready())", true);
    } catch (e) {
      record("workspaces channel ready (window.__workspaces.ready())", false, e.message);
    }

    // B2 — the requests plugin's client (phase 3 increment 3.17): the ✦ toggle
    // and the console exist only once the loader activated it, after boot, so
    // every requests check below runs past this wait.
    {
      const readyCheck = "plugins ready: the requests client is active (window.__plugins.ready())";
      try {
        const plugins = await page.evaluate(async () => (await window.__plugins.ready()).plugins);
        record(readyCheck, plugins.some((p) => p.id === "requests" && p.state === "active"), JSON.stringify(plugins));
      } catch (e) {
        record(readyCheck, false, e.message);
      }
    }

    // Seed a server workspace so the switcher has content and there's an active
    // workspace to add file windows / spawn a terminal into. In server mode the
    // switcher IS the projection — the app starts empty until a workspace exists;
    // creating one makes syncServerWorkspaces open it.
    const fileAbs = path.join(tmp.files, "sample.md");
    const renameFileAbs = path.join(tmp.files, "renametest.md");
    try {
      const seeded = await page.evaluate(async () => {
        const created = await window.__workspaces.create({ name: "Smoke WS" });
        const id = created && (created.id || (created.workspace && created.workspace.id));
        return { id };
      });
      record("seed server workspace", !!seeded.id, JSON.stringify(seeded));
    } catch (e) {
      record("seed server workspace", false, e.message);
    }

    // C — open a markdown file as a file window in the active workspace; it renders
    // its content (exercises addItem(file) -> reconcileFileWindows ->
    // createFileView -> fetch -> marked -> innerHTML).
    try {
      await page.evaluate(async (absPath) => {
        const id = window.__workspaces.list()[0]?.id;
        if (id) await window.__workspaces.addItem(id, { type: "file", ref: { path: absPath }, title: "sample.md" });
      }, fileAbs);
      await page.waitForFunction(
        "!!document.querySelector('.file-window .markdown-body') && /ZSAMPLE42/.test(document.querySelector('.file-window .markdown-body').innerText)",
        { timeout: 10000 },
      );
      record("file window renders a markdown file", true);
    } catch (e) {
      const txt = await page.$eval(".file-window .markdown-body", (el) => el.innerText.slice(0, 80)).catch(() => "(no file window)");
      record("file window renders a markdown file", false, `body="${txt}" ${e.message}`);
    }

    // C2 — rename a file window: the persisted item.title rides the delta and
    // repaints the header IN PLACE (no workspace reopen). Guards the reconcile
    // name-signature gap + the renderWindows title-reuse gap. Empty reverts to
    // the derived basename.
    try {
      const target = await page.evaluate(() => {
        for (const ws of window.__workspaces.list()) {
          const item = (ws.items || []).find((i) => i.type === "file");
          if (item) return { wsId: ws.id, itemId: item.id };
        }
        return null;
      });
      if (!target) throw new Error("no file item in any workspace");
      await page.evaluate(async (t) => window.__workspaces.renameItem(t.wsId, t.itemId, "Renamed FW"), target);
      await page.waitForFunction(
        "(document.querySelector('.file-window .file-window-title')?.textContent || '') === 'Renamed FW'",
        { timeout: 6000 },
      );
      record("file window title repaints on a rename delta", true);
      await page.evaluate(async (t) => window.__workspaces.renameItem(t.wsId, t.itemId, "   "), target);
      await page.waitForFunction(
        "(document.querySelector('.file-window .file-window-title')?.textContent || '') === 'sample.md'",
        { timeout: 6000 },
      );
      record("empty rename reverts a file window to its basename", true);
      // Double-click the file title -> inline input -> Enter (renameFileWindow's
      // optimistic path + persist). Complements E3 (a stack terminal) by editing
      // a master-region window.
      await page.evaluate(() => {
        const el = document.querySelector(".file-window .file-window-title");
        el?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await page.waitForSelector(".file-window .window-title-input", { timeout: 4000 });
      await typeInTitleInput(page, ".file-window .window-title-input", "Notes.md");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "window.__workspaces.list().some((ws) => (ws.items||[]).some((i) => i.type === 'file' && i.title === 'Notes.md'))",
        { timeout: 6000 },
      );
      const fwPainted = await page.evaluate(
        () => (document.querySelector(".file-window .file-window-title")?.textContent || "") === "Notes.md",
      );
      record("double-click a file window title renames + persists", fwPainted);
    } catch (e) {
      // Block-scoped label: this catch wraps FOUR checks, so pinning the failure
      // on the first one's name reported a check that had already passed and sent
      // debugging to the wrong place.
      const txt = await page.$eval(".file-window .file-window-title", (el) => el.textContent).catch(() => "(none)");
      record("file-window rename block (C2) ran to completion", false, `title="${txt}" ${e.message}`);
    }

    // C3 — with no base terminal dir on the workspace, the file picker (📁)
    // opens at the server's default dir (/api/config.defaultDir, the
    // SCRIPTORIUM_DEFAULT_PROJECT_DIR here), NOT the workspace's empty
    // auto-created scratch dir.
    const pickerOpenedAt = async () => {
      await page.click("#pickerButton");
      // showPicker shows "Loading…" until the dir loads, then focuses the list.
      await page.waitForFunction(
        "!document.querySelector('#filePicker').hidden" +
          " && document.activeElement === document.querySelector('#filePickerList')" +
          " && document.querySelector('#filePickerPath')?.textContent !== 'Loading…'",
        { timeout: 5000 },
      );
      return page.$eval("#filePickerPath", (el) => el.textContent);
    };
    const closePickerByEscape = async () => {
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#filePicker').hidden", { timeout: 5000 });
    };
    try {
      const start = await page.evaluate(async () => {
        const { workspaceSlice } = await import("/js/core/state.js");
        const { activeWorkspace } = await import("/js/model/workspaces.js");
        const ws = activeWorkspace();
        return { workspace: Boolean(ws), baseTerminalDir: ws?.baseTerminalDir || "", defaultDir: workspaceSlice.get().config?.defaultDir ?? null };
      });
      const shown = await pickerOpenedAt();
      record(
        "file picker opens at /api/config.defaultDir when the workspace has no base terminal dir",
        start.workspace && start.baseTerminalDir === "" && start.defaultDir === tmp.project && shown === tmp.project,
        JSON.stringify({ ...start, shown }),
      );
      await closePickerByEscape();
    } catch (e) {
      const p = await page.$eval("#filePickerPath", (el) => el.textContent).catch(() => "(none)");
      record("file picker opens at /api/config.defaultDir when the workspace has no base terminal dir", false, `path="${p}" ${e.message}`);
      await page.keyboard.press("Escape").catch(() => {});
    }

    // C3b — the picker's open-by-path field: "o" focuses it, a relative path
    // (against the shown dir, the default project dir here) resolves + opens as
    // a file window.
    try {
      await page.click("#pickerButton");
      // showPicker focuses the list only after the async dir load; "o" routes
      // through the picker's keydown handler only once focus is inside it.
      await page.waitForFunction(
        "!document.querySelector('#filePicker').hidden && document.activeElement === document.querySelector('#filePickerList')",
        { timeout: 5000 },
      );
      await page.keyboard.press("o");
      await page.waitForFunction(
        "document.activeElement === document.querySelector('#filePickerOpenPath')",
        { timeout: 5000 },
      );
      await page.keyboard.type("note.txt");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "document.querySelector('#filePicker').hidden && [...document.querySelectorAll('.file-window-title')].some((el) => el.textContent === 'note.txt')",
        { timeout: 10000 },
      );
      record("picker open-by-path opens a relative path as a file window", true);
      // Close it again so later checks see the workspace as before.
      await page.evaluate(() => {
        const win = [...document.querySelectorAll(".file-window")].find(
          (w) => w.querySelector(".file-window-title")?.textContent === "note.txt",
        );
        win?.querySelector(".window-close")?.click();
      });
      await page.waitForFunction(
        "![...document.querySelectorAll('.file-window-title')].some((el) => el.textContent === 'note.txt')",
        { timeout: 5000 },
      );
    } catch (e) {
      const titles = await page.$$eval(".file-window-title", (els) => els.map((el) => el.textContent)).catch(() => []);
      record("picker open-by-path opens a relative path as a file window", false, `windows=${JSON.stringify(titles)} ${e.message}`);
      await page.keyboard.press("Escape").catch(() => {});
    }

    // C4 — "/" opens the workspace search overlay (regression: the report-viewer
    // removal deleted the main-page "/" binding along with the report search).
    // Empty query lists every workspace; a garbage query shows the empty state;
    // Escape dismisses.
    try {
      await page.evaluate(() => document.querySelector("#keyboardSink").focus());
      await page.keyboard.press("/");
      await page.waitForFunction(
        "!document.querySelector('#workspaceSearchOverlay').hidden" +
          " && document.activeElement === document.querySelector('#workspaceSearchInput')" +
          " && document.querySelectorAll('#workspaceSearchResults .search-result').length >= 1",
        { timeout: 5000 },
      );
      record("'/' opens the workspace search (input focused, workspaces listed)", true);
      await page.type("#workspaceSearchInput", "zzzqxv");
      await page.waitForFunction(
        "!!document.querySelector('#workspaceSearchResults .search-empty')",
        { timeout: 5000 },
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#workspaceSearchOverlay').hidden", { timeout: 5000 });
      record("workspace search filters + Escape closes it", true);
    } catch (e) {
      const vis = await page.$eval("#workspaceSearchOverlay", (el) => String(el.hidden)).catch(() => "(missing)");
      record("'/' opens the workspace search (input focused, workspaces listed)", false, `hidden=${vis} ${e.message}`);
    }

    // LIN-4.28b — the linear plugin's page markup (phase 4 increment 4.28b,
    // plugins/linear/client/markup.js). Self-contained, for linear only. With
    // the plugin on (this page), once plugins.ready settles: each slot's root
    // elements sit right before its `<!-- slot:linear-… -->` comment, in order,
    // under the parent index.html had them in (lit-html's empty start marker
    // first), and each of those ids and the pages' inner ids is in the page
    // exactly once. A page whose /api/config lists linear as off (answered in
    // page memory): none of those ids is in the page, every slot comment is
    // still there with nothing rendered at it, nothing under /plugins/linear/
    // is fetched, `z` and `a` open nothing and the page raises no error.
    {
      const LINEAR_SLOTS = [
        ["linear-page-titles", ".top-bar", ["linearPlanPageTitle", "linearInboxPageTitle"]],
        ["linear-service-nav", "#serviceNavigation", ["linearServiceNavigation"]],
        ["linear-chip", ".top-bar-right", ["linearWidget"]],
        ["linear-pages", ".app-shell", ["linearPlanView", "linearInboxView"]],
        ["linear-search", ".app-shell", ["linearInboxSearchOverlay", "linearPlanSearchOverlay"]],
      ];
      const LINEAR_INNER_IDS = [
        "linearInboxToggle", "linearPlanToggle", "linearServiceToggle", "linearToggle", "linearCount", "linearLatest",
        "linearConnect", "linearDnd", "linearClear", "linearDropdown", "linearPlanPath", "linearPlanIssue",
        "linearPlanIssuePool", "linearPlanIssueMaster", "linearPlanIssueDivider", "linearPlanIssueStack", "linearPlanLive",
        "linearInboxDetail", "linearInboxLive", "linearInboxSearchInput", "linearInboxSearchResults",
        "linearPlanSearchInput", "linearPlanSearchResults",
      ];
      // Per slot: its comments, the parent's match, and the elements between
      // lit-html's empty start marker and the slot comment (null without one).
      const readLinearSlots = (p) => p.evaluate((slots, innerIds) => {
        const comments = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) comments.push(node);
        const out = {};
        for (const [name, parent] of slots) {
          const found = comments.filter((node) => node.data.trim() === `slot:${name}`);
          const at = found[0];
          let marker = null;
          const ids = [];
          for (let node = at?.previousSibling; node; node = node.previousSibling) {
            if (node.nodeType === Node.COMMENT_NODE && node.data === "") { marker = node; break; }
            if (node.nodeType === Node.COMMENT_NODE && /^\s*slot:/.test(node.data)) break;
            if (node.nodeType === Node.ELEMENT_NODE) ids.unshift(node.id);
          }
          out[name] = { count: found.length, parentOk: Boolean(at?.parentElement?.matches(parent)), ids: marker ? ids : null };
        }
        const allIds = [...slots.flatMap(([, , ids]) => ids), ...innerIds];
        out.idCounts = Object.fromEntries(allIds.map((id) => [id, document.querySelectorAll(`[id="${id}"]`).length]));
        return out;
      }, LINEAR_SLOTS, LINEAR_INNER_IDS);
      const onCheck = "linear markup (4.28b): with the plugin on, each slot's root elements sit right before its slot comment, in order, under index.html's parent, and every Linear id is in the page once";
      try {
        await page.evaluate(() => window.__plugins.ready());
        const slots = await readLinearSlots(page);
        const placed = LINEAR_SLOTS.every(([name, , ids]) =>
          slots[name].count === 1 && slots[name].parentOk && JSON.stringify(slots[name].ids) === JSON.stringify(ids));
        record(onCheck, placed && Object.values(slots.idCounts).every((n) => n === 1), JSON.stringify(slots));
      } catch (e) {
        record(onCheck, false, e.message);
      }

      const offCheck = "linear markup (4.28b): with the plugin off, none of its ids is in the page, its slots stay empty, nothing under /plugins/linear/ loads, z and a open nothing, no page error";
      let linearOffContext = null;
      try {
        const realConfig = await (await fetch(`${url}/api/config`)).json();
        realConfig.plugins = (realConfig.plugins || []).map((entry) => (entry.id === "linear" ? { ...entry, state: "off" } : entry));
        linearOffContext = await browser.createBrowserContext();
        const offPage = await linearOffContext.newPage();
        const offErrors = [];
        const linearRequests = [];
        offPage.on("pageerror", (err) => offErrors.push(err.message));
        await offPage.setViewport({ width: 1440, height: 900 });
        await offPage.setRequestInterception(true);
        offPage.on("request", (request) => {
          if (request.isInterceptResolutionHandled()) return;
          const pathname = new URL(request.url()).pathname;
          if (pathname.startsWith("/plugins/linear/")) linearRequests.push(pathname);
          if (pathname === "/api/config") {
            request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(realConfig) });
          } else {
            request.continue();
          }
        });
        await offPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await offPage.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
        const status = await offPage.evaluate(async () => (await window.__plugins.ready()).plugins);
        const slots = await readLinearSlots(offPage);
        await offPage.evaluate(() => document.querySelector("#keyboardSink")?.focus());
        await offPage.keyboard.press("z");
        await offPage.keyboard.press("a");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const opened = await offPage.evaluate(() => [...document.querySelectorAll(".plan-view")].some((el) => el.hidden === false));
        const empty = LINEAR_SLOTS.every(([name]) => slots[name].count === 1 && (slots[name].ids === null || slots[name].ids.length === 0));
        record(offCheck,
          !status.some((p) => p.id === "linear") && empty && Object.values(slots.idCounts).every((n) => n === 0)
            && linearRequests.length === 0 && !opened && offErrors.length === 0,
          JSON.stringify({ status: status.map((p) => `${p.id}:${p.state}`), slots, linearRequests, opened, offErrors }));
      } catch (e) {
        record(offCheck, false, e.message);
      } finally {
        await linearOffContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // C4b — Plan owns "/" while it is open (workspace search must not steal it).
    // Seed the OPS-711 case: a foreign blocker with no project of its own
    // must stay on the current map, not dump into "No project".
    try {
      const planTicketBody = `See [ENG-127](https://linear.app/acme/issue/ENG-127) and [OPS-711](https://linear.app/acme/issue/OPS-711).\n\n${Array.from({ length: 24 }, (_, i) => `Scroll line ${i + 1}.`).join("\n\n")}\n\nSee [Linear](https://linear.app).`;
      await fetch(`${url}/api/linear/plan/_test/set`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          issues: [
            {
              identifier: "ENG-127",
              title: "Owned bottleneck elsewhere",
              mine: true,
              assignee: "Wren",
              projectId: "analysis",
              projectName: "Initial analysis",
              blockedBy: [],
              blocks: ["ENG-174"],
              state: "In Progress",
              stateType: "started",
              description: planTicketBody,
              creator: "Wren",
              createdAt: new Date(Date.now() - 86400_000 * 20).toISOString(),
              comments: [
                {
                  id: "cmt-later",
                  body: "Later note",
                  createdAt: new Date(Date.now() - 3600_000).toISOString(),
                  user: { name: "Bea" },
                },
                {
                  id: "cmt-first",
                  body: "First note",
                  createdAt: new Date(Date.now() - 86400_000 * 3).toISOString(),
                  user: { name: "Ada" },
                },
              ],
              history: [
                {
                  createdAt: new Date(Date.now() - 86400_000 * 4).toISOString(),
                  actor: { name: "Ada" },
                  fromState: { name: "Todo" },
                  toState: { name: "In Progress" },
                },
              ],
            },
            {
              identifier: "ENG-174",
              title: "Waiting on analysis",
              mine: true,
              assignee: "Wren",
              projectId: "analysis",
              projectName: "Initial analysis",
              blockedBy: ["ENG-127"],
              blocks: [],
              state: "Todo",
              stateType: "unstarted",
              description: planTicketBody,
            },
            {
              identifier: "ENG-200",
              title: "Ready analysis ticket",
              mine: true,
              assignee: "Wren",
              projectId: "analysis",
              projectName: "Initial analysis",
              blockedBy: [],
              blocks: [],
              state: "Todo",
              stateType: "unstarted",
              description: planTicketBody,
            },
            {
              identifier: "OPS-917",
              title: "Owned stuck ticket",
              mine: true,
              assignee: "Wren",
              projectId: "platform",
              projectName: "Platform infrastructure",
              blockedBy: ["OPS-711"],
              blocks: [],
              state: "In Progress",
              stateType: "started",
              description: planTicketBody,
            },
            {
              identifier: "OPS-500",
              title: "Ready platform ticket",
              mine: true,
              assignee: "Wren",
              projectId: "platform",
              projectName: "Platform infrastructure",
              blockedBy: [],
              blocks: [],
              state: "Todo",
              stateType: "unstarted",
              description: planTicketBody,
            },
            {
              identifier: "OPS-711",
              title: "Silent-failure liveness",
              mine: false,
              assignee: "Saul",
              projectId: null,
              projectName: null,
              blockedBy: [],
              blocks: ["OPS-917"],
              state: "In Progress",
              stateType: "started",
              description: planTicketBody,
            },
          ],
        }),
      });
      await bareCommand("z");
      await page.waitForFunction(
        "!document.querySelector('#linearPlanView')?.hidden && document.querySelector('[data-plan-id=\"ENG-127\"]')",
        { timeout: 8000 },
      );
      record("'z' opens Plan", true);
      await page.waitForFunction(
        "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'next'" +
          " && document.querySelector('.plan-box.is-next.is-active-focus')" +
          " && document.querySelector('.plan-next-card.is-selected')?.dataset.planId === 'ENG-127'",
        { timeout: 5000 },
      );
      record("Plan Next pane shows the keyboard caret", true);
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'projects'" +
          " && document.querySelector('.plan-box.is-projects.is-active-focus')" +
          " && document.querySelector('.plan-project.is-selected')",
        { timeout: 5000 },
      );
      record("Plan Tab highlights Projects", true);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'map'" +
          " && document.querySelector('.plan-path-stage.is-active-focus')" +
          " && document.querySelector('.plan-map-card.is-focus')" +
          " && document.querySelector('#linearPlanIssue')?.hidden !== false",
        { timeout: 5000 },
      );
      record("Plan Enter from Projects focuses the map", true);
      await page.keyboard.press("h");
      await page.keyboard.press("h");
      await page.waitForFunction(
        "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'projects'" +
          " && document.querySelector('.plan-box.is-projects.is-active-focus')" +
          " && document.querySelector('.plan-project.is-selected')",
        { timeout: 5000 },
      );
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'ready'" +
          " && document.querySelector('.plan-box.is-ready.is-active-focus')" +
          " && document.querySelector('.plan-ready-card.is-selected')?.dataset.planId === 'ENG-200'" +
          " && [...document.querySelectorAll('.plan-ready-group .plan-ready-name')].map((el) => el.textContent).join('|') === 'Initial analysis|Platform infrastructure'",
        { timeout: 5000 },
      );
      record("Plan Tab highlights Ready grouped by project", true);
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'map'" +
          " && document.querySelector('.plan-path-stage.is-active-focus')" +
          " && document.querySelector('.plan-map-card.is-focus')",
        { timeout: 5000 },
      );
      const mapBefore = await page.$eval(".plan-map-card.is-focus", (el) => el.dataset.planId);
      await page.keyboard.press("j");
      await page.waitForFunction(
        (prev) => {
          const id = document.querySelector(".plan-map-card.is-focus")?.dataset.planId;
          return id && id !== prev;
        },
        { timeout: 5000 },
        mapBefore,
      );
      record("Plan map j/k moves between issues", true);
      await page.keyboard.press("Enter");
      await page.waitForFunction("document.querySelector('#linearPlanIssue')?.hidden === false", { timeout: 5000 });
      await page.waitForFunction(
        "(() => { const scroller = document.querySelector('.plan-issue-layout'); return scroller && scroller.scrollHeight > scroller.clientHeight + 40; })()",
        { timeout: 8000 },
      );
      await page.waitForFunction(
        "document.querySelector('#linearPlanIssueMaster a[href*=\"/issue/\"]')",
        { timeout: 8000 },
      );
      const openedFrom = await page.$eval(
        "#linearPlanIssueMaster .plan-issue-window",
        (el) => el.dataset.planId,
      );
      const openedTo = await page.evaluate((from) => {
        const link = [...document.querySelectorAll("#linearPlanIssueMaster a[href]")].find((anchor) => {
          const href = anchor.getAttribute("href") || "";
          const match = href.match(/linear\.app\/[^/\s]+\/issue\/([A-Z][A-Z0-9]+-\d+)/i);
          return match && match[1].toUpperCase() !== from;
        });
        const match = (link?.getAttribute("href") || "").match(/issue\/([A-Z][A-Z0-9]+-\d+)/i);
        if (!link || !match) throw new Error("no other-ticket markdown link");
        link.click();
        return match[1].toUpperCase();
      }, openedFrom);
      await page.waitForFunction(
        (from, to) => {
          const overlay = document.querySelector("#linearPlanIssue");
          const master = document.querySelector("#linearPlanIssueMaster .plan-issue-window");
          const stacked = document.querySelector("#linearPlanIssueStack .plan-issue-window");
          return (
            overlay?.classList.contains("is-stack") &&
            master?.dataset.planId === to &&
            stacked?.dataset.planId === from
          );
        },
        { timeout: 8000 },
        openedFrom,
        openedTo,
      );
      record("Plan ticket link opens as master and stacks the previous ticket", true);
      const planNavigationBefore = await page.evaluate(async () => {
        const root = document.querySelector("#linearPlanIssueMaster .plan-issue-window");
        const composer = root.querySelector("[data-issue-compose=root]");
        composer.value = "Keep this Plan draft while reading the Inbox";
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        const scroller = root.querySelector(".plan-issue-layout");
        scroller.style.scrollBehavior = "auto";
        scroller.scrollTop = 190;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return {
          ids: [...document.querySelectorAll("#linearPlanIssue .plan-issue-window")].map((node) => node.dataset.planId),
          draft: composer.value,
          scrollTop: scroller.scrollTop,
        };
      });
      await page.click("#linearInboxToggle");
      await page.waitForFunction(() => document.querySelector("#linearInboxView")?.hidden === false);
      await page.click("#linearPlanToggle");
      await page.waitForFunction(() => document.querySelector("#linearPlanView")?.hidden === false);
      const planNavigationAfter = await page.evaluate(() => {
        const root = document.querySelector("#linearPlanIssueMaster .plan-issue-window");
        return {
          ids: [...document.querySelectorAll("#linearPlanIssue .plan-issue-window")].map((node) => node.dataset.planId),
          draft: root?.querySelector("[data-issue-compose=root]")?.value,
          scrollTop: root?.querySelector(".plan-issue-layout")?.scrollTop,
        };
      });
      record(
        "Linear tabs preserve the Plan issue stack, draft, and document position",
        JSON.stringify(planNavigationBefore.ids) === JSON.stringify(planNavigationAfter.ids) &&
          planNavigationBefore.draft === planNavigationAfter.draft &&
          Math.abs(planNavigationBefore.scrollTop - planNavigationAfter.scrollTop) <= 1,
        JSON.stringify({ before: planNavigationBefore, after: planNavigationAfter }),
      );
      await page.click("#linearPlanToggle");
      record("clicking the selected Plan tab keeps it open", await page.$eval("#linearPlanView", (view) => !view.hidden));
      await page.evaluate(() => {
        const composer = document.querySelector("#linearPlanIssueMaster [data-issue-compose=root]");
        composer.value = "";
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#linearPlanView").focus({ preventScroll: true });
      });
      await page.keyboard.down("Shift");
      await page.keyboard.press("KeyJ");
      await page.keyboard.up("Shift");
      await page.waitForFunction(
        (id) => document.querySelector(".plan-issue-window.is-focus")?.dataset.planId === id,
        { timeout: 5000 },
        openedFrom,
      );
      record("Plan ticket J/K moves focus through the stack", true);
      await page.keyboard.down("Shift");
      await page.keyboard.press("KeyK");
      await page.keyboard.up("Shift");
      await page.waitForFunction(
        (id) => document.querySelector(".plan-issue-window.is-focus")?.dataset.planId === id,
        { timeout: 5000 },
        openedTo,
      );
      await page.waitForFunction(
        "(() => { const scroller = document.querySelector('#linearPlanIssueMaster .plan-issue-layout'); return scroller && scroller.scrollHeight > scroller.clientHeight + 40; })()",
        { timeout: 8000 },
      );
      const nestedScroll = await page.evaluate(() => {
        const root = document.querySelector("#linearPlanIssueMaster .plan-issue-window");
        if (!root) return "missing-window";
        const layout = root.querySelector(".plan-issue-layout");
        const extras = [...root.querySelectorAll(".plan-issue-doc, .plan-issue-props, .markdown-body")].filter((el) => {
          const style = getComputedStyle(el);
          return el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(style.overflowY);
        });
        if (!layout || layout.scrollHeight <= layout.clientHeight + 40) return "layout-not-scrollable";
        if (extras.length) return extras.map((el) => el.className).join(",");
        return "";
      });
      if (nestedScroll) throw new Error(`nested ticket scrollers: ${nestedScroll}`);
      record("Plan ticket has a single scrollbar", true);
      const planProps = await page.$eval("#linearPlanIssueMaster .plan-issue-props", (el) => el.textContent);
      if (!/Status/.test(planProps) || !/In Progress/.test(planProps) || !/Assignee/.test(planProps)) {
        throw new Error(`plan ticket props missing status: ${planProps}`);
      }
      record("Plan ticket shows shared status props", true);
      await page.waitForFunction(
        `(() => {
          const root = document.querySelector('.plan-issue-window[data-plan-id="ENG-127"]');
          const items = [...(root?.querySelectorAll("[data-activity-kind]") || [])];
          const kinds = items.map((el) => el.dataset.activityKind);
          const text = items.map((el) => el.textContent).join("\\n");
          const heading = root?.querySelector(".plan-issue-activity > h3")?.textContent || "";
          return (
            heading === "Activity" &&
            kinds[0] === "created" &&
            text.includes("First note") &&
            text.includes("Later note") &&
            text.indexOf("First note") < text.indexOf("Later note")
          );
        })()`,
        { timeout: 8000 },
      );
      record("Plan ticket activity is chronological", true);
      await page.$eval(
        '.plan-issue-window[data-plan-id="ENG-127"] [data-issue-compose="root"]',
        (el) => {
          el.focus();
          el.scrollIntoView({ block: "nearest" });
        },
      );
      await page.keyboard.type("Posted from Plan");
      await page.keyboard.down("Meta");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Meta");
      await page.waitForFunction(
        `(() => {
          const root = document.querySelector('.plan-issue-window[data-plan-id="ENG-127"]');
          const text = [...(root?.querySelectorAll("[data-activity-kind=comment]") || [])]
            .map((el) => el.textContent)
            .join("\\n");
          return text.includes("Posted from Plan");
        })()`,
        { timeout: 8000 },
      );
      record("Plan ticket posts a comment with ⌘↵", true);
      await page.click('.plan-issue-window[data-plan-id="ENG-127"] [data-comment-id="cmt-first"] [data-issue-verb="reply"]');
      await page.waitForFunction(
        'document.activeElement?.getAttribute("data-issue-compose") === "cmt-first"',
        { timeout: 5000 },
      );
      await page.keyboard.type("Reply from Plan");
      await page.keyboard.down("Meta");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Meta");
      await page.waitForFunction(
        `document.querySelector('.plan-issue-window[data-plan-id="ENG-127"] [data-comment-id="cmt-first"] .plan-issue-replies')?.textContent.includes("Reply from Plan")`,
        { timeout: 8000 },
      );
      record("Plan ticket replies stay nested under the parent comment", true);
      const issueScroll = await page.$eval(
        "#linearPlanIssueMaster .plan-issue-layout",
        (el) => el.scrollTop,
      );
      await page.keyboard.press("j");
      await page.waitForFunction(
        (prev) => (document.querySelector("#linearPlanIssueMaster .plan-issue-layout")?.scrollTop || 0) > prev,
        { timeout: 5000 },
        issueScroll,
      );
      record("Plan ticket j/k scrolls the document", true);
      await page.keyboard.press("f");
      await page.waitForFunction("document.querySelectorAll('.plan-issue-hint').length > 0", { timeout: 5000 });
      record("Plan ticket f shows link hints", true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        "!document.querySelector('.plan-issue-hints') && document.querySelector('#linearPlanIssue')?.hidden === false",
        { timeout: 5000 },
      );
      record("Plan ticket Escape clears hints and keeps the popup", true);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (remaining) => {
          const overlay = document.querySelector("#linearPlanIssue");
          const windows = [...(overlay?.querySelectorAll(".plan-issue-window") || [])];
          return overlay?.hidden === false && windows.length === 1 && windows[0]?.dataset.planId === remaining;
        },
        { timeout: 5000 },
        openedFrom,
      );
      record("Plan Enter closes only the focused ticket", true);
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#linearPlanIssue')?.hidden !== false", { timeout: 5000 });
      record("Plan Escape closes the last ticket", true);
      await page.keyboard.press("/");
      await page.waitForFunction(
        "!document.querySelector('#linearPlanSearchOverlay').hidden" +
          " && document.querySelector('#workspaceSearchOverlay').hidden" +
          " && document.activeElement === document.querySelector('#linearPlanSearchInput')",
        { timeout: 5000 },
      );
      record("Plan '/' opens Plan search, not workspace search", true);
      await page.type("#linearPlanSearchInput", "711");
      await page.waitForFunction(
        "[...document.querySelectorAll('#linearPlanSearchResults .search-result-title')].some((el) => /OPS-711/.test(el.textContent))",
        { timeout: 5000 },
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "document.querySelector('#linearPlanSearchOverlay').hidden" +
          " && document.querySelector('#linearPlanView')?.dataset.focusGroup === 'map'" +
          " && document.querySelector('.plan-project.is-current')?.dataset.planProject === 'platform'" +
          " && document.querySelector('.plan-map-card.is-focus')?.dataset.planId === 'OPS-711'",
        { timeout: 5000 },
      );
      record("Plan search 711 stays on Platform infrastructure", true);
      await page.keyboard.press("z");
      await page.waitForFunction("document.querySelector('#linearPlanView')?.hidden", { timeout: 5000 });
      record("'z' closes Plan", true);
    } catch (e) {
      record("Plan '/' opens Plan search, not workspace search", false, e.message);
      await page.evaluate(() => {
        document.querySelector("#linearPlanSearchOverlay") && (document.querySelector("#linearPlanSearchOverlay").hidden = true);
        if (document.querySelector("#linearPlanView") && !document.querySelector("#linearPlanView").hidden) {
          document.querySelector("#serviceBack")?.click();
        }
      }).catch(() => {});
    }

    // Copy-link spies for the Linear checks: capture clipboard writes and every
    // call that would ACT on a notification (open it in Linear, mark it read,
    // dismiss it). The Linear open POST and
    // window.open are swallowed so a regression never deep-links the host's
    // real Linear app. restoreLinearCopySpies puts every stub back.
    const installLinearCopySpies = () =>
      page.evaluate(() => {
        if (window.__smokeLinearSpies) return;
        const spies = {
          copied: [],
          acted: [],
          opened: [],
          clipboard: Object.getOwnPropertyDescriptor(navigator, "clipboard") || null,
          fetch: window.fetch,
          open: window.open,
        };
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value) => {
              spies.copied.push(String(value));
            },
          },
        });
        window.fetch = (input, init) => {
          const raw = typeof input === "string" ? input : input?.url || "";
          const method = String(init?.method || input?.method || "GET").toUpperCase();
          const pathname = new URL(raw, window.location.href).pathname;
          if (method === "POST" && pathname === "/api/linear/open") {
            spies.acted.push(pathname);
            return Promise.resolve(
              new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (method === "POST" && /^\/api\/linear\/notifications\/(read|dismiss|clear)$/.test(pathname)) {
            spies.acted.push(pathname);
          }
          return spies.fetch.call(window, input, init);
        };
        window.open = (href) => {
          spies.opened.push(String(href));
          return null;
        };
        window.__smokeLinearSpies = spies;
      });
    const restoreLinearCopySpies = () =>
      page
        .evaluate(() => {
          const spies = window.__smokeLinearSpies;
          if (!spies) return;
          if (spies.clipboard) Object.defineProperty(navigator, "clipboard", spies.clipboard);
          else delete navigator.clipboard;
          window.fetch = spies.fetch;
          window.open = spies.open;
          delete window.__smokeLinearSpies;
        })
        .catch(() => {});

    try {
      await fetch(`${url}/api/linear/inbox/_test/set`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          notifications: [
            {
              id: "lin-unread-comment",
              type: "issueNewComment",
              identifier: "ENG-127",
              title: "ENG-127 Owned bottleneck elsewhere",
              issueTitle: "Owned bottleneck elsewhere",
              actor: "Saul",
              summary: "Need a second look at the silent failure.",
              url: "https://linear.app/acme/issue/ENG-127#comment-cmt-later",
              commentId: "cmt-later",
              createdAt: new Date().toISOString(),
              readAt: null,
            },
            {
              id: "lin-unread-assign",
              type: "issueAssignedToYou",
              identifier: "OPS-917",
              title: "OPS-917 Owned stuck ticket",
              issueTitle: "Owned stuck ticket",
              actor: "Ada",
              createdAt: new Date(Date.now() - 3600_000).toISOString(),
              readAt: null,
            },
            {
              id: "lin-read-status",
              type: "issueStatusChanged",
              identifier: "ENG-200",
              title: "ENG-200 Ready analysis ticket",
              issueTitle: "Ready analysis ticket",
              actor: "Wren",
              createdAt: new Date(Date.now() - 86400_000).toISOString(),
              readAt: new Date(Date.now() - 86000_000).toISOString(),
            },
          ],
        }),
      });
      await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
      await page.keyboard.press("a");
      await page.waitForFunction(
        "!document.querySelector('#linearInboxView')?.hidden" +
          " && document.querySelector('[data-inbox-id=\"lin-unread-comment\"]')" +
          " && document.querySelector('#linearWidget')?.classList.contains('is-inbox-open')",
        { timeout: 8000 },
      );
      // The Plan roundtrip visited an empty Inbox, whose All group remains
      // selected on reopen. Navigate to Unread through its existing shortcut.
      if (await page.$eval("#linearInboxView", (view) => view.dataset.focusGroup === "all")) {
        await page.keyboard.down("Shift");
        await page.keyboard.press("Tab");
        await page.keyboard.up("Shift");
      }
      record("'a' opens the retained Linear Inbox and Unread remains reachable", true);
      await page.waitForFunction(
        "document.querySelector('[data-inbox-count=unread]')?.textContent === '2'" +
          " && document.querySelector('[data-inbox-count=all]')?.textContent === '3'" +
          " && document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-unread-comment'",
        { timeout: 5000 },
      );
      record("Inbox Unread lists live cards and keeps read history in All", true);
      await page.waitForFunction(
        "document.querySelector('.inbox-detail .plan-issue-props')?.textContent.includes('Status')" +
          " && document.querySelector('.inbox-detail .plan-issue-props')?.textContent.includes('In Progress')" +
          " && document.querySelector('.inbox-detail .plan-issue-props')?.textContent.includes('Assignee')",
        { timeout: 8000 },
      );
      record("Inbox ticket reuses Plan status props", true);
      const inboxActivity = await page.evaluate(() => {
        const items = [...document.querySelectorAll(".inbox-detail [data-activity-kind]")];
        const kinds = items.map((el) => el.dataset.activityKind);
        const text = items.map((el) => el.textContent).join("\n");
        return {
          kinds: kinds.join(","),
          first: text.indexOf("First note"),
          later: text.indexOf("Later note"),
          heading: document.querySelector(".inbox-detail .plan-issue-activity > h3")?.textContent || "",
        };
      });
      if (
        inboxActivity.heading !== "Activity" ||
        inboxActivity.kinds.split(",")[0] !== "created" ||
        inboxActivity.first < 0 ||
        inboxActivity.later < 0 ||
        inboxActivity.first > inboxActivity.later
      ) {
        throw new Error(`inbox ticket activity order: ${JSON.stringify(inboxActivity)}`);
      }
      record("Inbox ticket reuses chronological Linear activity", true);
      await page.waitForFunction(
        'document.querySelector(".inbox-detail .plan-issue-comment[data-comment-id=\\"cmt-later\\"].is-target")',
        { timeout: 8000 },
      );
      record("Inbox comment notification opens the comment", true);
      // Copy link rides on EVERY Linear notification, not only reviews: a
      // ticket's detail bar offers it between mark read and open Linear. It
      // copies the link "open Linear" would open (the notification's own URL,
      // else the server's inboxUrl: no link is built from the identifier, phase
      // 1 increment 1.6) and never acts on the notification: it stays unread.
      await page.waitForFunction(
        `(() => {
          const bar = document.querySelector('.inbox-detail-window[data-inbox-id="lin-unread-comment"] .inbox-detail-bar');
          const verbs = [...(bar?.querySelectorAll("[data-inbox-verb]") || [])];
          const copy = verbs.find((el) => el.dataset.inboxVerb === "copy");
          return (
            verbs.map((el) => el.dataset.inboxVerb).join(",") === "read,copy,linear" &&
            copy?.textContent.trim() === "copy link"
          );
        })()`,
        { timeout: 5000 },
      );
      record("Inbox ticket notification offers copy link (mark read · copy link · open Linear)", true);
      await installLinearCopySpies();
      try {
        const inboxCopyLeftUnread = (id) =>
          page.evaluate((itemId) => {
            const spies = window.__smokeLinearSpies;
            return {
              unread: document.querySelector("[data-inbox-count=unread]")?.textContent || "",
              row: Boolean(document.querySelector(`[data-inbox-list=unread] [data-inbox-id="${itemId}"]`)),
              readVerb: Boolean(
                document.querySelector(`.inbox-detail-window[data-inbox-id="${itemId}"] [data-inbox-verb="read"]`),
              ),
              acted: spies.acted.slice(),
              opened: spies.opened.slice(),
            };
          }, id);
        const leftUnread = (s) => s.unread === "2" && s.row && s.readVerb && !s.acted.length && !s.opened.length;
        await page.click('.inbox-detail-window[data-inbox-id="lin-unread-comment"] [data-inbox-verb="copy"]');
        await page.waitForFunction(
          "window.__smokeLinearSpies?.copied.at(-1) === 'https://linear.app/acme/issue/ENG-127#comment-cmt-later'" +
            " && /Copied link/.test(document.querySelector('#status')?.textContent || '')",
          { timeout: 5000 },
        );
        const afterComment = await inboxCopyLeftUnread("lin-unread-comment");
        if (!leftUnread(afterComment)) {
          throw new Error(`inbox copy acted on the notification: ${JSON.stringify(afterComment)}`);
        }
        record("Inbox copy link copies a ticket notification's URL and leaves it unread", true);
        await page.evaluate(() => {
          window.dispatchEvent(new CustomEvent("linear:notification-open", {
            cancelable: true,
            detail: { id: "lin-unread-assign" },
          }));
        });
        // Wait out the ticket load: its settle re-renders the detail bar, which
        // would detach the button mid-click.
        await page.waitForFunction(
          `(() => {
            const detail = document.querySelector('.inbox-detail-window[data-inbox-id="lin-unread-assign"]');
            return (
              document.querySelector(".inbox-row.is-selected")?.dataset.inboxId === "lin-unread-assign" &&
              detail?.querySelector('[data-inbox-verb="copy"]') &&
              detail.querySelector(".plan-issue-props dl") &&
              ![...detail.querySelectorAll(".plan-issue-empty")].some((el) => /Loading/.test(el.textContent))
            );
          })()`,
          { timeout: 8000 },
        );
        await page.click('.inbox-detail-window[data-inbox-id="lin-unread-assign"] [data-inbox-verb="copy"]');
        // LINEAR_WORKSPACE "" and no API read: no slug, so inboxUrl is
        // linear.app's root.
        await page.waitForFunction(
          "window.__smokeLinearSpies?.copied.at(-1) === 'https://linear.app/'",
          { timeout: 5000 },
        ).catch(async (error) => {
          const copied = await page.evaluate(() => window.__smokeLinearSpies?.copied.at(-1) ?? null);
          throw new Error(`${error.message}; copied ${JSON.stringify(copied)}`);
        });
        const afterAssign = await inboxCopyLeftUnread("lin-unread-assign");
        if (!leftUnread(afterAssign)) {
          throw new Error(`inbox copy acted on the notification: ${JSON.stringify(afterAssign)}`);
        }
        record("Inbox copy link on a notification with no URL of its own copies the inbox URL (no built-in workspace)", true);
      } finally {
        await restoreLinearCopySpies();
      }
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("linear:notification-open", {
          cancelable: true,
          detail: { id: "lin-read-status" },
        }));
      });
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.dataset.focusGroup === 'all'" +
          " && document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-read-status'",
        { timeout: 5000 },
      );
      record("Linear notification click opens that inbox row", true);
      await page.click("#linearPlanToggle");
      await page.waitForFunction(() => document.querySelector("#linearPlanView")?.hidden === false);
      await page.click("#linearInboxToggle");
      await page.waitForFunction(() => document.querySelector("#linearInboxView")?.hidden === false);
      record(
        "Linear tabs retain the selected Inbox history row and focus group",
        await page.evaluate(() => document.querySelector("#linearInboxView")?.dataset.focusGroup === "all" &&
          document.querySelector(".inbox-row.is-selected")?.dataset.inboxId === "lin-read-status"),
      );
      await page.click("#linearInboxToggle");
      record("clicking the selected Inbox tab keeps it open", await page.$eval("#linearInboxView", (view) => !view.hidden));
      await page.click("#serviceBack");
      await page.waitForFunction(() => document.querySelector("#linearInboxView")?.hidden);
      await page.click("#linearServiceToggle");
      await page.waitForFunction(() => document.querySelector("#linearInboxView")?.hidden === false);
      record("Linear global entry returns to the last selected child view", true);
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("linear:notification-open", {
          cancelable: true,
          detail: { id: "lin-unread-comment" },
        }));
      });
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.dataset.focusGroup === 'unread'" +
          " && document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-unread-comment'",
        { timeout: 5000 },
      );
      await page.keyboard.press("c");
      await page.waitForFunction(
        'document.activeElement?.getAttribute("data-issue-compose") === "root" && document.querySelector("#linearInboxView")?.contains(document.activeElement)',
        { timeout: 5000 },
      );
      record("Inbox c focuses the comment composer", true);
      await page.keyboard.type("Posted from Inbox");
      await page.keyboard.down("Meta");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Meta");
      await page.waitForFunction(
        `(() => {
          const field = document.querySelector(".inbox-detail [data-issue-compose=root]");
          return (
            document.querySelector(".inbox-detail").textContent.includes("Posted from Inbox") &&
            field &&
            field.value === "" &&
            !field.disabled &&
            document.activeElement === field
          );
        })()`,
        { timeout: 8000 },
      );
      record("Inbox ticket posts a comment with ⌘↵", true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        'document.activeElement?.id === "linearInboxView"',
        { timeout: 5000 },
      );
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.dataset.focusGroup === 'all'" +
          " && document.querySelector('.inbox-box.is-all.is-active-focus')" +
          " && document.querySelector('[data-inbox-list=all] .inbox-row.is-selected')",
        { timeout: 5000 },
      );
      record("Inbox Tab highlights All history", true);
      await page.keyboard.press("/");
      await page.waitForFunction(
        "!document.querySelector('#linearInboxSearchOverlay').hidden" +
          " && document.activeElement === document.querySelector('#linearInboxSearchInput')",
        { timeout: 5000 },
      );
      await page.type("#linearInboxSearchInput", "ready");
      await page.waitForFunction(
        "[...document.querySelectorAll('#linearInboxSearchResults .search-result-title')].some((el) => /ENG-200/.test(el.textContent))",
        { timeout: 5000 },
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "document.querySelector('#linearInboxSearchOverlay').hidden" +
          " && document.querySelector('#linearInboxView')?.dataset.focusGroup === 'all'" +
          " && document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-read-status'",
        { timeout: 5000 },
      );
      record("Inbox '/' searches history, including already-read cards", true);
      await page.keyboard.press("h");
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.dataset.focusGroup === 'unread'",
        { timeout: 5000 },
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.dataset.focusGroup === 'detail'" +
          " && document.querySelector('.inbox-detail.is-active-focus')" +
          " && document.querySelector('[data-inbox-count=unread]')?.textContent === '2'" +
          " && document.querySelector('[data-inbox-list=unread] [data-inbox-id=\"lin-unread-comment\"]')",
        { timeout: 5000 },
      );
      record("Inbox Enter focuses the ticket without marking it read", true);
      const inboxScroll = await page.evaluate(() => {
        const view = document.querySelector("#linearInboxView");
        const detail = document.querySelector(".inbox-detail");
        const body = document.querySelector(".inbox-detail .plan-issue-layout");
        if (!view || !detail || !body) return "missing-detail";
        if (detail.clientHeight > view.clientHeight + 2) return "detail-taller-than-view";
        const pad = document.createElement("div");
        pad.id = "inboxSmokeTall";
        pad.style.height = "2400px";
        body.append(pad);
        const extras = [...body.querySelectorAll(".markdown-body")].filter((el) => {
          const style = getComputedStyle(el);
          return el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(style.overflowY);
        });
        if (!/(auto|scroll)/.test(getComputedStyle(body).overflowY)) return "body-not-scrollable";
        if (body.scrollHeight <= body.clientHeight + 40) return "body-not-overflowing";
        if (extras.length) return extras.map((el) => el.className).join(",");
        return "";
      });
      if (inboxScroll) throw new Error(`inbox detail scroll: ${inboxScroll}`);
      record("Inbox detail has a single scrollbar", true);
      const detailScroll = await page.$eval(".inbox-detail .plan-issue-layout", (el) => el.scrollTop);
      await page.keyboard.press("j");
      await page.waitForFunction(
        (prev) => (document.querySelector(".inbox-detail .plan-issue-layout")?.scrollTop || 0) > prev,
        { timeout: 5000 },
        detailScroll,
      );
      record("Inbox detail j/k scrolls the document", true);
      await page.evaluate(async () => {
        const { refreshLinearNotifications } = await import("/plugins/linear/client/legacy/widgets/linear.js");
        await refreshLinearNotifications({ fresh: true });
      });
      await page.waitForFunction(
        "document.querySelector('#linearWidget')?.dataset.notifIds?.includes('lin-unread-comment')" +
          " && document.querySelector('#linearWidget')?.dataset.notifIds?.includes('lin-unread-assign')",
        { timeout: 5000 },
      );
      record("Unread widget lists the live inbox cards", true);
      await page.keyboard.press("d");
      await page.waitForFunction(
        "document.querySelector('[data-inbox-count=unread]')?.textContent === '1'" +
          " && document.querySelector('[data-inbox-list=unread] [data-inbox-id=\"lin-unread-comment\"]') == null" +
          " && document.querySelector('#linearInboxView')?.dataset.focusGroup === 'unread'" +
          " && document.querySelector('[data-inbox-box=unread]')?.classList.contains('is-active-focus')" +
          " && !document.querySelector('.inbox-detail.is-active-focus')" +
          " && document.querySelector('[data-inbox-list=unread] .inbox-row.is-selected')?.dataset.inboxId === 'lin-unread-assign'",
        { timeout: 5000 },
      );
      record("Inbox d from detail marks read and returns focus to Unread", true);
      await page.waitForFunction(
        "!document.querySelector('#linearWidget')?.dataset.notifIds?.includes('lin-unread-comment')" +
          " && document.querySelector('#linearWidget')?.dataset.notifIds?.includes('lin-unread-assign')",
        { timeout: 5000 },
      );
      record("Inbox d removes that card from the unread widget", true);
      const stalePollDidNotRestore = await page.evaluate(async () => {
        const { refreshLinearNotifications } = await import("/plugins/linear/client/legacy/widgets/linear.js");
        const realFetch = window.fetch;
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        let heldOnce = false;
        window.fetch = async (input, init) => {
          const rawUrl = typeof input === "string" ? input : input?.url || "";
          const url = new URL(rawUrl, window.location.href);
          if (
            !heldOnce &&
            String(init?.method || input?.method || "GET").toUpperCase() === "GET" &&
            url.pathname === "/api/linear/notifications"
          ) {
            heldOnce = true;
            await held;
          }
          return realFetch(input, init);
        };
        try {
          const pending = refreshLinearNotifications({ fresh: true });
          window.dispatchEvent(
            new CustomEvent("linear-notifications:changed", {
              detail: { ids: ["lin-unread-assign"], refresh: false },
            }),
          );
          release();
          await pending;
          return !document.querySelector("#linearWidget")?.dataset.notifIds?.includes("lin-unread-assign");
        } finally {
          window.fetch = realFetch;
        }
      });
      if (!stalePollDidNotRestore) throw new Error("stale widget poll restored a dropped card");
      record("A stale widget poll cannot restore an inbox-acked card", true);
      await page.evaluate(async () => {
        const { refreshLinearNotifications } = await import("/plugins/linear/client/legacy/widgets/linear.js");
        await refreshLinearNotifications({ fresh: true });
      });
      await page.waitForFunction(
        "document.querySelector('[data-inbox-list=all] [data-inbox-id=\"lin-unread-comment\"]')",
        { timeout: 3000 },
      );
      record("Read inbox cards remain in All", true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.hidden" +
          " && !document.querySelector('#linearWidget')?.classList.contains('is-inbox-open')",
        { timeout: 5000 },
      );
      record("Escape closes Linear inbox", true);
      await page.keyboard.press("a");
      await page.waitForFunction(
        "!document.querySelector('#linearInboxView')?.hidden" +
          " && document.querySelector('#linearWidget')?.classList.contains('is-inbox-open')" +
          " && document.querySelector('#linearInboxView')?.dataset.focusGroup === 'unread'" +
          " && document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-unread-assign'",
        { timeout: 5000 },
      );
      record("'a' opens Linear inbox", true);
      await page.keyboard.press("a");
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.hidden" +
          " && !document.querySelector('#linearWidget')?.classList.contains('is-inbox-open')",
        { timeout: 5000 },
      );
      record("'a' closes Linear inbox", true);
    } catch (e) {
      record("Linear inbox history surface", false, e.message);
      await page.evaluate(() => {
        document.querySelector("#linearInboxSearchOverlay") && (document.querySelector("#linearInboxSearchOverlay").hidden = true);
        if (document.querySelector("#linearInboxView") && !document.querySelector("#linearInboxView").hidden) {
          document.querySelector("#serviceBack")?.click();
        }
      }).catch(() => {});
    }

    // Reviews (`o`) with the pr-reviews plugin off (phase 3 increment 3.16; an
    // unavailable plugin, or one that failed at the server's start, is the
    // same): the loader never fetches its client or stylesheet, so `o`/`O` are
    // unbound (no notice, nothing opens), no Reviews page, nav group or opener
    // exists, none of its markup is in the page (4.28b: its slots stay empty)
    // and nothing asks /api/pr-reviews. The populated page, and the 2.9c toast
    // with the plugin on and the setting off, are probe-reviews-page-browser's;
    // its markup with the plugin on is the 4.28b block below.
    try {
      const reviewsErrorsBefore = consoleErrors.length;
      const off = await page.evaluate(async () => {
        await window.__plugins.ready();
        const { pluginHost } = await import("/js/core/plugin-host.js");
        const { workspaceSlice } = await import("/js/core/state.js");
        const entry = (workspaceSlice.get().config?.plugins || []).find((plugin) => plugin.id === "pr-reviews") || null;
        return {
          state: entry?.state ?? null,
          client: entry?.client ?? null,
          oOwner: pluginHost.keys.match("o")?.owner ?? null,
          pages: ["reviews-page", "reviews-settings", "reviews-dropdown"].filter((id) => pluginHost.pages.get(id)),
          nav: Boolean(pluginHost.nav.get("reviews")),
          opener: Boolean(pluginHost.openers.get("reviews")),
          sheet: Boolean(document.querySelector('link[data-plugin="pr-reviews"], link[href="/reviews.css"]')),
        };
      });
      const reviewsFetched = sameOriginPaths.filter((pathname) => /^\/plugins\/pr-reviews\//.test(pathname)
        || /^\/api\/pr-reviews/.test(pathname) || /^\/js\/(?:reviews-|pr-review-terminal|widgets\/pr-reviews)/.test(pathname));
      record(
        "pr-reviews off: its client and stylesheet never load (no o binding, Reviews page, nav group or opener; nothing fetched from /plugins/pr-reviews/, /api/pr-reviews or the Reviews modules)",
        off.state === "off" && off.client === "/plugins/pr-reviews/client/index.js" && off.oOwner === null
          && off.pages.length === 0 && !off.nav && !off.opener && !off.sheet && reviewsFetched.length === 0,
        JSON.stringify({ off, reviewsFetched }),
      );
      await page.evaluate(() => {
        window.__reviewsOffNotices = [];
        window.addEventListener("app:notice", (event) => window.__reviewsOffNotices.push(event.detail?.message));
        document.querySelector("#keyboardSink")?.focus();
      });
      await page.keyboard.press("o");
      await page.keyboard.down("Shift");
      await page.keyboard.press("O");
      await page.keyboard.up("Shift");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const pressed = await page.evaluate(() => ({
        notices: window.__reviewsOffNotices.length,
        // Absent (4.28b: the plugin off renders no markup) is not open.
        page: document.querySelector("#reviewsView")?.hidden === false,
        nav: document.querySelector("#reviewsServiceNavigation")?.hidden === false,
      }));
      record("'o' / 'O' with the pr-reviews plugin off are unbound: no notice, no Reviews page",
        pressed.notices === 0 && !pressed.page && !pressed.nav, JSON.stringify(pressed));
      const markupLeft = await page.evaluate(() => [
        ...["reviewsServiceNavigation", "prReviewsWidget", "reviewsView", "reviewsSettings"].filter((id) => document.getElementById(id)),
        ...(document.querySelector(".service-nav-note") ? [".service-nav-note"] : []),
      ]);
      record("Reviews off: none of its markup is in the page (no nav tab, note, chip, page or settings modal; 4.28b)",
        markupLeft.length === 0, JSON.stringify(markupLeft));
      const reviewsErrors = consoleErrors.slice(reviewsErrorsBefore);
      record("Reviews off logs no console errors", reviewsErrors.length === 0, reviewsErrors.join(" | "));
    } catch (e) {
      record("Reviews off (o)", false, e.message);
    }

    // --- pr-reviews (4.28b): the Reviews markup with the plugin ON -----------
    // Self-contained (its own isolated server and browser context): the
    // manifest's probe.env turns the plugin on here (the /dev/null gh seam makes
    // this isolated instance eligible; its poll fails, no Codex runs). Once the
    // client activated, every id plugins/pr-reviews/client/markup.js holds is in
    // the page, and each block's root sits right before its
    // `<!-- slot:pr-reviews-* -->` comment, in the parent index.html held it in;
    // and lit renders each template exactly as the HTML parser parses its text
    // (index.html's markup, verbatim).
    {
      const reviewsOnCheck = "pr-reviews on (4.28b): after activation every Reviews markup id exists and each block's root sits at its index.html slot";
      const reviewsFidelityCheck = "pr-reviews on (4.28b): each markup.js template renders exactly as the HTML parser parses its text";
      const reviewsRevealCheck = "pr-reviews on (4.28b): closing the late-rendered Reviews page acknowledges the active terminal's alert (the covered -> visible edge)";
      let reviewsContext = null;
      let reviewsServer = null;
      try {
        const markupSrc = fs.readFileSync(path.join(ROOT, "plugins/pr-reviews/client/markup.js"), "utf8");
        const sources = Object.fromEntries([...markupSrc.matchAll(/^export const (\w+) = html`([^`]*)`;$/gm)].map((m) => [m[1], m[2]]));
        const ids = [...markupSrc.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
        // slot -> [the root's id (or .class), its parent's id (or .class)]
        const SLOTS = {
          "pr-reviews-nav": ["reviewsServiceNavigation", "serviceNavigation"],
          "pr-reviews-nav-note": [".service-nav-note", ".top-bar-right"],
          "pr-reviews-chip": ["prReviewsWidget", ".top-bar-right"],
          "pr-reviews-page": ["reviewsView", ".app-shell"],
          "pr-reviews-settings": ["reviewsSettings", ".app-shell"],
        };
        const reviewsPort = await freePort();
        const reviewsUrl = `http://127.0.0.1:${reviewsPort}`;
        const reviewsState = path.join(tmp.base, "state-pr-reviews");
        fs.mkdirSync(reviewsState, { recursive: true });
        fs.mkdirSync(path.join(tmp.base, "workspaces-pr-reviews"), { recursive: true });
        reviewsServer = spawnProbeServer({
          dir: tmp.base,
          cwd: ROOT,
          keep: KEEP,
          env: {
            ...env,
            PORT: String(reviewsPort),
            REPORT_VIEWER_STATE_DIR: reviewsState,
            REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp.base, "workspaces-pr-reviews"),
            REPORT_VIEWER_WORKTREES_ROOT: path.join(reviewsState, "worktrees"),
            REPORT_VIEWER_PR_REVIEWS: "1",
            REPORT_VIEWER_PR_REVIEWS_GH: "/dev/null",
            REPORT_VIEWER_REAL_CODEX: "/dev/null",
          },
        });
        await waitForProbeServer(reviewsServer);
        await waitForHttp(`${reviewsUrl}/api/config`, 15000);
        reviewsContext = await browser.createBrowserContext();
        const reviewsPage = await reviewsContext.newPage();
        const reviewsPageErrors = [];
        reviewsPage.on("pageerror", (err) => reviewsPageErrors.push(err.message));
        await reviewsPage.setViewport({ width: 1440, height: 900 });
        await reviewsPage.goto(reviewsUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await reviewsPage.waitForFunction(() => typeof window.__plugins?.ready === "function", { timeout: 8000 });
        const placed = await reviewsPage.evaluate(async (slots, wanted) => {
          const status = await window.__plugins.ready();
          const plugin = status.plugins.find((entry) => entry.id === "pr-reviews") || null;
          const label = (node) => (node?.id ? node.id : node ? `.${[...node.classList][0] || node.localName}` : null);
          const at = {};
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const slot = /^slot:(pr-reviews-[a-z-]+)$/.exec(node.data.trim())?.[1];
            if (!slot || !(slot in slots)) continue;
            let root = node.previousSibling;
            while (root && root.nodeType !== Node.ELEMENT_NODE) root = root.previousSibling;
            at[slot] = [label(root), label(node.parentElement)];
          }
          return { state: plugin?.state ?? null, error: plugin?.error || "", at, missing: wanted.filter((id) => !document.getElementById(id)) };
        }, SLOTS, ids);
        record(reviewsOnCheck,
          placed.state === "active" && ids.length >= 5 && placed.missing.length === 0
            && JSON.stringify(placed.at) === JSON.stringify(SLOTS) && reviewsPageErrors.length === 0,
          JSON.stringify({ ...placed, ids: ids.length, reviewsPageErrors }));
        const fidelity = await reviewsPage.evaluate(async (texts) => {
          const { render } = await import("/js/core/html.js");
          const markup = await import("/plugins/pr-reviews/client/markup.js");
          const out = {};
          for (const [name, text] of Object.entries(texts)) {
            const rendered = document.createElement("div");
            render(markup[name], rendered);
            const parsed = document.createElement("template");
            parsed.innerHTML = text;
            out[name] = rendered.childElementCount === 1 && parsed.content.childElementCount === 1
              && rendered.firstElementChild.isEqualNode(parsed.content.firstElementChild);
          }
          return out;
        }, sources);
        record(reviewsFidelityCheck,
          Object.keys(fidelity).join() === "navGroup,navNote,chip,page,settingsModal" && Object.values(fidelity).every(Boolean),
          JSON.stringify(fidelity));
        // The page renders after app.js's boot, yet closing it is still the
        // covered -> visible edge (toasts.js observeWorkspaceWindowPoolReveal):
        // app.js acknowledges the active terminal's agent alert (an ack POST
        // for agent:<id> from "terminal-window"), as F3 pins for a static
        // surface. A fake active terminal; the ack's answer does not matter.
        await reviewsPage.bringToFront();
        const reveal = await reviewsPage.evaluate(async () => {
          const frames = (n) => new Promise((resolve) => {
            const step = (left) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve());
            step(n);
          });
          const { layoutSlice } = await import("/js/core/state.js");
          const acks = [];
          const nativeFetch = window.fetch;
          window.fetch = (url, init) => {
            if (String(url).includes("/api/notifications/ack")) {
              try {
                acks.push(JSON.parse(init?.body || "{}"));
              } catch {
                /* not JSON */
              }
            }
            return nativeFetch(url, init);
          };
          const view = document.getElementById("reviewsView");
          const before = layoutSlice.get().activeWindow;
          layoutSlice.set({ activeWindow: { type: "terminal", terminalId: "probe-reveal" } });
          try {
            view.hidden = false;
            await frames(2);
            const covered = acks.filter((ack) => ack.id === "agent:probe-reveal").length;
            view.hidden = true;
            await frames(3);
            await new Promise((resolve) => setTimeout(resolve, 50));
            return { focused: document.hasFocus(), covered, revealed: acks.filter((ack) => ack.id === "agent:probe-reveal" && ack.widgetId === "terminal-window").length };
          } finally {
            layoutSlice.set({ activeWindow: before });
            window.fetch = nativeFetch;
          }
        });
        record(reviewsRevealCheck, reveal.focused && reveal.covered === 0 && reveal.revealed === 1, JSON.stringify(reveal));
      } catch (e) {
        for (const name of [reviewsOnCheck, reviewsFidelityCheck, reviewsRevealCheck]) {
          if (!results.some((r) => r.name === name)) record(name, false, e.message);
        }
      } finally {
        await reviewsContext?.close().catch(() => {});
        reviewsServer?.kill("SIGKILL");
        await page.bringToFront().catch(() => {});
      }
    }

    // The Gmail widget's in-flight poll fence (parity with Linear's
    // createLatestResource poll) and the Linear/Slack DND epoch guard.
    try {
      const fence = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, timeoutMs = 3000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await sleep(20);
          }
          return Boolean(predicate());
        };
        const { refreshGmailNotifications } = await import("/plugins/google/client/legacy/widgets/gmail.js");
        const { NOTIFICATION_DND_CHANGED_EVENT } = await import("/js/notifications/dnd.js");
        const realFetch = window.fetch.bind(window);
        const gmailPayload = {
          configured: true,
          inboxUrl: "https://mail.google.com/mail/u/0/#inbox",
          notifications: [
            {
              id: "GFENCE1",
              label: "Email",
              actor: "Ada",
              title: "Fence me",
              createdAt: Date.now() - 1000,
              url: "https://mail.google.com/mail/u/0/#inbox/GFENCE1",
            },
            {
              id: "GFENCE2",
              label: "Email",
              actor: "Bo",
              title: "Second card",
              createdAt: Date.now() - 2000,
              url: "https://mail.google.com/mail/u/0/#inbox/GFENCE2",
            },
          ],
        };
        // A gate the next matching GET awaits, so we can hold one stale poll.
        let gate = null;
        const armGate = () => {
          let release;
          const promise = new Promise((resolve) => {
            release = resolve;
          });
          gate = { promise, release, used: false };
          return gate;
        };
        window.fetch = async (input, init) => {
          const rawUrl = typeof input === "string" ? input : input?.url || "";
          const requestUrl = new URL(rawUrl, window.location.href);
          const method = String(init?.method || input?.method || "GET").toUpperCase();
          if (method === "GET" && requestUrl.pathname === "/api/gmail/notifications") {
            if (gate && !gate.used) {
              gate.used = true;
              await gate.promise;
            }
            return new Response(JSON.stringify(gmailPayload), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (method === "POST" && requestUrl.pathname === "/api/gmail/notifications/read") {
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return realFetch(input, init);
        };
        const gmailToggle = document.querySelector("#gmailToggle");
        const countText = () => document.querySelector("#gmailCount")?.textContent || "";
        const cardButton = (id) =>
          document.querySelector(`#gmailDropdown .gmail-notif-action[data-read="${id}"]`);
        let fenceHeld = false;
        try {
          // Populate the widget with both cards (no gate yet) — the count badge
          // renders regardless of dropdown state and survives the dropdown
          // closing on a card click, so we assert on it.
          await refreshGmailNotifications();
          if (!(await waitFor(() => countText() === "2"))) {
            throw new Error("gmail fence cards did not populate the count");
          }
          // Open the dropdown so the per-card Mark-read control renders.
          gmailToggle?.click();
          if (!(await waitFor(() => cardButton("GFENCE1") != null))) {
            throw new Error("gmail fence Mark-read control did not render");
          }
          // Hold the NEXT poll, then Mark-read GFENCE1 mid-flight.
          const g = armGate();
          const stalePoll = refreshGmailNotifications();
          cardButton("GFENCE1").click();
          if (!(await waitFor(() => countText() === "1"))) {
            throw new Error("Mark-read did not drop the card");
          }
          // Release the stale poll — its pre-ack snapshot must not restore GFENCE1.
          g.release();
          await stalePoll;
          await sleep(60);
          fenceHeld = countText() === "1";
        } finally {
          window.fetch = realFetch;
          if (document.querySelector("#gmailWidget")?.classList.contains("open")) {
            gmailToggle?.click();
          }
          await refreshGmailNotifications().catch(() => {});
        }

        // Linear/Slack DND epoch guard: an epoch-only frame (revision === null)
        // must NOT flip the bell off. The handler runs synchronously on dispatch.
        const linearDnd = document.querySelector("#linearDnd");
        window.dispatchEvent(
          new CustomEvent(NOTIFICATION_DND_CHANGED_EVENT, {
            detail: { source: "linear", enabled: true, epoch: "epoch-a", revision: 5 },
          }),
        );
        const linearEnabled = linearDnd?.getAttribute("aria-pressed") === "true";
        window.dispatchEvent(
          new CustomEvent(NOTIFICATION_DND_CHANGED_EVENT, {
            detail: { source: "linear", enabled: false, epoch: "epoch-b", revision: null },
          }),
        );
        const linearStayedPressed = linearDnd?.getAttribute("aria-pressed") === "true";
        // Restore: a valid revision turns it back off so later scenarios start clean.
        window.dispatchEvent(
          new CustomEvent(NOTIFICATION_DND_CHANGED_EVENT, {
            detail: { source: "linear", enabled: false, epoch: "epoch-c", revision: 6 },
          }),
        );

        return { fenceHeld, linearEnabled, linearStayedPressed };
      });
      if (!fence.fenceHeld) throw new Error("a stale Gmail poll restored a Mark-read card");
      record("A stale Gmail poll cannot restore a Mark-read card (fence)", true);
      if (!fence.linearEnabled || !fence.linearStayedPressed) {
        throw new Error("an epoch-only DND frame flipped the Linear bell off");
      }
      record("Linear DND ignores an epoch-only (revision-null) frame", true);
    } catch (e) {
      record("Gmail poll fence + Linear DND epoch guard", false, e.message);
    }

    // Gmail cards collapse by thread: the server lists unread MESSAGES, the
    // widget shows one card per conversation, and a thread card's actions and
    // × carry every message id it stands for.
    try {
      const threads = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, timeoutMs = 3000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await sleep(20);
          }
          return Boolean(predicate());
        };
        const { refreshGmailNotifications } = await import("/plugins/google/client/legacy/widgets/gmail.js");
        const realFetch = window.fetch.bind(window);
        const now = Date.now();
        const iso = (ago) => new Date(now - ago).toISOString();
        // Deliberately NOT in server order, so the widget's own sorts decide:
        // GTHREAD's newest reply (GT-NEW) is newer than GREPLY, so its card
        // leads and shows GT-NEW's subject. GREPLY is a lone reply whose
        // threadId differs from its id, so its card key is NOT a message id.
        const messages = [
          { id: "GREPLY", threadId: "GROOT", label: "Email", actor: "Cy", title: "Re: Solo", createdAt: iso(2000) },
          { id: "GT-OLD", threadId: "GTHREAD", label: "Email", actor: "Bo", title: "Plan", createdAt: iso(4000) },
          { id: "GT-MID", threadId: "GTHREAD", label: "Email", actor: "Ada", title: "Re: Plan", createdAt: iso(3000) },
          { id: "GT-NEW", threadId: "GTHREAD", label: "Email", actor: "Bo", title: "Re: Plan", summary: "newest reply", createdAt: iso(1000) },
        ];
        const posts = [];
        window.fetch = async (input, init) => {
          const rawUrl = typeof input === "string" ? input : input?.url || "";
          const requestUrl = new URL(rawUrl, window.location.href);
          const method = String(init?.method || input?.method || "GET").toUpperCase();
          if (method === "GET" && requestUrl.pathname === "/api/gmail/notifications") {
            return new Response(
              JSON.stringify({ configured: true, inboxUrl: "https://mail.google.com/mail/u/0/", notifications: messages }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (method === "POST" && requestUrl.pathname.startsWith("/api/gmail/")) {
            posts.push({ path: requestUrl.pathname, body: JSON.parse(init?.body || "{}") });
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return realFetch(input, init);
        };
        const gmailToggle = document.querySelector("#gmailToggle");
        const countText = () => document.querySelector("#gmailCount")?.textContent || "";
        const cards = () => [...document.querySelectorAll("#gmailDropdown .chip-notif")];
        const postedIds = (action) =>
          posts.filter((post) => post.path === `/api/gmail/notifications/${action}`).map((post) => post.body.ids || [post.body.id]);
        const out = {};
        try {
          await refreshGmailNotifications();
          out.count = (await waitFor(() => countText() === "2")) ? "2" : countText();
          out.toggleLabel = gmailToggle?.getAttribute("aria-label") || "";
          gmailToggle?.click();
          await waitFor(() => cards().length > 0);
          out.order = cards().map((card) => card.dataset.id);
          const lead = cards()[0];
          out.leadPill = lead?.querySelector(".gmail-thread-count")?.textContent || "";
          out.leadTitle = lead?.querySelector(".chip-notif-title")?.textContent || "";
          out.leadSummary = lead?.querySelector(".chip-notif-summary")?.textContent || "";
          out.leadMeta = lead?.querySelector(".chip-notif-meta")?.textContent || "";
          out.soloPill = cards()[1]?.querySelector(".gmail-thread-count") != null;
          // × on the 3-message thread, then Mark read on the lone reply.
          document.querySelector('#gmailDropdown [data-close="GTHREAD"]')?.click();
          await waitFor(() => postedIds("dismiss").length === 1 && countText() === "1");
          out.countAfterDismiss = countText();
          document.querySelector('#gmailDropdown [data-read="GROOT"]')?.click();
          await waitFor(() => postedIds("read").length === 1);
          out.dismissIds = postedIds("dismiss")[0] || null;
          out.readIds = postedIds("read")[0] || null;
          // Mark all read covers every message of every thread.
          await refreshGmailNotifications();
          await waitFor(() => countText() === "2");
          gmailToggle?.click();
          await waitFor(() => document.querySelector("#gmailDropdown .gmail-mark-all") != null);
          document.querySelector("#gmailDropdown .gmail-mark-all")?.click();
          await waitFor(() => postedIds("read").length === 2 && postedIds("dismiss").length === 2);
          out.markAllReadIds = postedIds("read")[1] || null;
          out.markAllDismissIds = postedIds("dismiss")[1] || null;
        } finally {
          window.fetch = realFetch;
          if (document.querySelector("#gmailWidget")?.classList.contains("open")) {
            gmailToggle?.click();
          }
          await refreshGmailNotifications().catch(() => {});
        }
        return out;
      });
      const sameIds = (actual, expected) =>
        JSON.stringify([...(actual || [])].sort()) === JSON.stringify([...expected].sort());
      const allIds = ["GT-NEW", "GT-MID", "GT-OLD", "GREPLY"];
      record(
        "Gmail collapses unread messages into one card per thread, newest thread first",
        threads.count === "2" &&
          threads.order.join(",") === "GTHREAD,GROOT" &&
          threads.leadPill === "3 unread" &&
          threads.leadTitle === "Re: Plan" &&
          threads.leadSummary === "newest reply" &&
          threads.leadMeta.startsWith("Bo, Ada · ") &&
          threads.soloPill === false &&
          threads.toggleLabel.startsWith("2 unread threads · 4 emails"),
        JSON.stringify(threads),
      );
      record(
        "A Gmail thread card's ×, Mark read and Mark all read post message ids, never thread keys",
        sameIds(threads.dismissIds, ["GT-NEW", "GT-MID", "GT-OLD"]) &&
          threads.countAfterDismiss === "1" &&
          sameIds(threads.readIds, ["GREPLY"]) &&
          sameIds(threads.markAllReadIds, allIds) &&
          sameIds(threads.markAllDismissIds, allIds),
        JSON.stringify(threads),
      );
    } catch (e) {
      record("Gmail thread collapse", false, e.message);
    }

    try {
      await fetch(`${url}/api/linear/inbox/_test/set`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          notifications: [
            {
              id: "lin-pr-comment",
              type: "pullRequestCommented",
              title: "fix the silent path",
              actor: "Zebulon Farrow",
              summary: "Traced it and you are right.",
              body: "Traced it and you are right.",
              url: "https://linear.app/acme/review/pr-7",
              createdAt: new Date().toISOString(),
              readAt: null,
            },
            {
              id: "lin-review-requested",
              type: "pullRequestReviewRequested",
              title: "Ada requested a review",
              actor: "Ada",
              url: "https://linear.app/acme/review/pr-9",
              createdAt: new Date(Date.now() - 60_000).toISOString(),
              readAt: null,
            },
            {
              id: "lin-project-update",
              type: "projectUpdateCreated",
              title: "Q4 platform update",
              actor: "Ada",
              url: "https://linear.app/acme/project/q4-platform/updates",
              createdAt: new Date(Date.now() - 120_000).toISOString(),
              readAt: null,
            },
            {
              id: "lin-pr-comment-mention",
              type: "pullRequestCommentMention",
              title: "fix the silent path",
              actor: "Ada",
              subtitle: "Ada mentioned you in a comment",
              url: "https://linear.app/acme/review/pr-7#comment-mention1",
              createdAt: new Date(Date.now() - 180_000).toISOString(),
              readAt: null,
            },
          ],
        }),
      });
      await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
      await page.keyboard.press("a");
      await page.waitForFunction(
        "!document.querySelector('#linearInboxView')?.hidden" +
          " && document.querySelector('[data-inbox-id=\"lin-pr-comment\"]')" +
          " && /Traced it/.test(document.querySelector('.inbox-row-summary')?.textContent || '')" +
          " && /Traced it/.test(document.querySelector('.inbox-detail-comment')?.textContent || '')",
        { timeout: 8000 },
      );
      record("Inbox PR comment notification shows the comment", true);
      await page.keyboard.press("j");
      await page.waitForFunction(
        "document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-review-requested'" +
          " && document.querySelector('[data-inbox-verb=\"copy\"]')" +
          " && document.querySelector('[data-inbox-verb=\"tab\"]')" +
          " && document.querySelector('.inbox-detail-url a')?.getAttribute('href') === 'https://linear.app/acme/review/pr-9'" +
          " && /This is a review request/.test(document.querySelector('.inbox-detail-window[data-inbox-id=\"lin-review-requested\"] .plan-issue-empty')?.textContent || '')",
        { timeout: 8000 },
      );
      record("Inbox review request shows copy-link and open-in-tab", true);
      await page.evaluate(() => {
        window.__smokeCopiedReviewUrl = null;
        window.__smokeOpenedReview = [];
        window.__smokeOrigOpen = window.open;
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value) => {
              window.__smokeCopiedReviewUrl = value;
            },
          },
        });
        window.open = (href, target, features) => {
          window.__smokeOpenedReview.push({ href, target, features });
          return null;
        };
      });
      await page.click('[data-inbox-verb="copy"]');
      await page.waitForFunction(
        "window.__smokeCopiedReviewUrl === 'https://linear.app/acme/review/pr-9'" +
          " && /Copied link/.test(document.querySelector('#status')?.textContent || '')",
        { timeout: 5000 },
      );
      record("Inbox review copy-link copies the review URL", true);
      await page.click('[data-inbox-verb="tab"]');
      await page.waitForFunction(
        "window.__smokeOpenedReview?.length === 1" +
          " && window.__smokeOpenedReview[0].href === 'https://linear.app/acme/review/pr-9'" +
          " && window.__smokeOpenedReview[0].target === '_blank'",
        { timeout: 5000 },
      );
      record("Inbox review open-in-tab opens the review URL", true);
      // Neither a ticket nor a review: copy link still rides the detail bar, and
      // with no composer to focus, `c` copies it.
      await page.keyboard.press("j");
      await page.waitForFunction(
        "document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-project-update'" +
          " && document.querySelector('.inbox-detail-window[data-inbox-id=\"lin-project-update\"] [data-inbox-verb=\"copy\"]')" +
          " && !document.querySelector('.inbox-detail-window[data-inbox-id=\"lin-project-update\"] [data-inbox-verb=\"tab\"]')",
        { timeout: 8000 },
      );
      await page.keyboard.press("c");
      await page.waitForFunction(
        "window.__smokeCopiedReviewUrl === 'https://linear.app/acme/project/q4-platform/updates'",
        { timeout: 5000 },
      );
      record("Inbox `c` copies a non-ticket notification's link", true);
      // Mentioned in a PR comment (no body from Linear) is still a PR, never a
      // request for your review.
      await page.keyboard.press("j");
      await page.waitForFunction(
        "document.querySelector('.inbox-row.is-selected')?.dataset.inboxId === 'lin-pr-comment-mention'" +
          " && /This is a pull request/.test(document.querySelector('.inbox-detail-window[data-inbox-id=\"lin-pr-comment-mention\"] .plan-issue-empty')?.textContent || '')" +
          " && !/review request/i.test(document.querySelector('.inbox-detail-window[data-inbox-id=\"lin-pr-comment-mention\"]')?.textContent || '')",
        { timeout: 8000 },
      );
      record("Inbox PR comment mention never claims a review request", true);
      await page.evaluate(() => {
        if (window.__smokeOrigOpen) window.open = window.__smokeOrigOpen;
      });
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        "document.querySelector('#linearInboxView')?.hidden",
        { timeout: 5000 },
      );
    } catch (e) {
      record("Inbox review request shows copy-link and open-in-tab", false, e.message);
      await page.evaluate(() => {
        if (window.__smokeOrigOpen) window.open = window.__smokeOrigOpen;
        document.querySelector("#linearInboxSearchOverlay") && (document.querySelector("#linearInboxSearchOverlay").hidden = true);
        if (document.querySelector("#linearInboxView") && !document.querySelector("#linearInboxView").hidden) {
          document.querySelector("#serviceBack")?.click();
        }
      }).catch(() => {});
    }

    // C2 — the seeded workspace shows in BOTH the left list and the top strip,
    // and is renamable (server workspaces all are).
    try {
      const rows = await page.$$eval("#tree .workspace-row", (els) => els.length);
      const tabs = await page.$$eval("#tabs .tab[data-workspace-key]", (els) => els.length);
      record("switcher shows the server workspace (list + strip)", rows >= 1 && tabs >= 1, `rows=${rows} tabs=${tabs}`);
    } catch (e) {
      record("switcher shows the server workspace (list + strip)", false, e.message);
    }

    // C3 — the workspace header can collapse only the list below it, then
    // restore that same populated tree. Exercise list focus too: collapsing
    // must run the normal workspace-focus transition, not leave stale window
    // rings or key routing behind. The state is device-local and durable.
    try {
      const before = await page.$$eval("#tree .workspace-row", (els) => els.length);
      await page.evaluate(async () => {
        const { focusList } = await import("/js/window.js");
        focusList();
      });
      await page.click("#workspaceListToggleButton");
      await page.waitForFunction(
        `document.querySelector('#tree').hidden &&
         getComputedStyle(document.querySelector('#tree')).display === 'none' &&
         document.querySelector('#workspaceListToggleButton').getAttribute('aria-expanded') === 'false' &&
         document.querySelector('#workspaceListToggleButton').getAttribute('aria-label') === 'Show workspaces' &&
         document.body.classList.contains('workspace-window-focused') &&
         document.activeElement === document.querySelector('#workspaceListToggleButton') &&
         JSON.parse(localStorage.getItem('report-viewer-state-v1') || '{}').workspaceListCollapsed === true`,
        { timeout: 3000 },
      );
      await page.click("#workspaceListToggleButton");
      await page.waitForFunction(
        `!document.querySelector('#tree').hidden &&
         document.querySelector('#workspaceListToggleButton').getAttribute('aria-expanded') === 'true' &&
         document.querySelector('#workspaceListToggleButton').getAttribute('aria-label') === 'Hide workspaces' &&
         JSON.parse(localStorage.getItem('report-viewer-state-v1') || '{}').workspaceListCollapsed === false`,
        { timeout: 3000 },
      );
      const after = await page.$$eval("#tree .workspace-row", (els) => els.length);
      record(
        "workspace header hides + restores the workspace list",
        before > 0 && after === before,
        `rows ${before}→${after}`,
      );
    } catch (e) {
      record("workspace header hides + restores the workspace list", false, e.message);
    }

    // C4 — the three workspace-list key dispatchers were collapsed into
    // handleGlobalKeydown's single overlay ladder. (a) with the
    // sink BLURRED the sole document-level router still advances the list (the
    // safety net the removed capture-phase block provided); (b) the file picker
    // and (c) the requests view each own their keys even with the list focused
    // underneath, so the workspace row does NOT move — the capture-phase block
    // had no picker/requests guard and used to steal ArrowDown/j from them.
    try {
      // Need >=2 sidebar rows so moveList can actually advance the index.
      await page.evaluate(async () => {
        while (window.__workspaces.list().length < 2) {
          await window.__workspaces.create({
            name: "List Key WS " + window.__workspaces.list().length,
          });
        }
      });
      await page.waitForFunction(
        "document.querySelectorAll('#tree .workspace-row').length >= 2",
        { timeout: 5000 },
      );

      // (a) sink blurred, state focus stays "list" -> j advances the row.
      const aBefore = await page.evaluate(async () => {
        const { focusList } = await import("/js/window.js");
        const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
        focusList(); // focuses the sink + selects the active row
        workspaceSlice.set({ selectedWorkspaceIndex: 0 });
        document.activeElement?.blur(); // sink blurred; layoutSlice.focus stays "list"
        return {
          focus: layoutSlice.get().focus,
          sinkFocused:
            document.activeElement === document.querySelector("#keyboardSink"),
          index: workspaceSlice.get().selectedWorkspaceIndex,
        };
      });
      await page.keyboard.press("j");
      const aAfter = await page.evaluate(async () => {
        const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
        return { focus: layoutSlice.get().focus, index: workspaceSlice.get().selectedWorkspaceIndex };
      });
      record(
        "list keys: j advances the list with the sink blurred (document net)",
        aBefore.focus === "list" &&
          !aBefore.sinkFocused &&
          aAfter.index === aBefore.index + 1 &&
          aAfter.focus === "list",
        JSON.stringify({ aBefore, aAfter }),
      );

      // (b) picker open, list focused underneath -> ArrowDown moves the picker
      // selection; the workspace row does not.
      await page.click("#pickerButton");
      await page.waitForFunction(
        "!document.querySelector('#filePicker').hidden && document.activeElement === document.querySelector('#filePickerList') && document.querySelectorAll('#filePickerList > *').length >= 2 && document.querySelectorAll('#filePickerList > .selected').length === 1",
        { timeout: 5000 },
      );
      const bBefore = await page.evaluate(async () => {
        const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
        layoutSlice.set({ focus: "list" }); // reproduce "list focused underneath the picker"
        const kids = [...document.querySelectorAll("#filePickerList > *")];
        return {
          pickerSel: kids.findIndex((k) => k.classList.contains("selected")),
          wsIndex: workspaceSlice.get().selectedWorkspaceIndex,
        };
      });
      await page.keyboard.press("ArrowDown");
      const bAfter = await page.evaluate(async () => {
        const { workspaceSlice } = await import("/js/core/state.js");
        const kids = [...document.querySelectorAll("#filePickerList > *")];
        return {
          pickerSel: kids.findIndex((k) => k.classList.contains("selected")),
          wsIndex: workspaceSlice.get().selectedWorkspaceIndex,
          open: !document.querySelector("#filePicker").hidden,
        };
      });
      record(
        "list keys: the open picker owns ArrowDown; the list row stays put",
        bAfter.open &&
          bAfter.pickerSel === bBefore.pickerSel + 1 &&
          bAfter.wsIndex === bBefore.wsIndex,
        JSON.stringify({ bBefore, bAfter }),
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#filePicker').hidden", {
        timeout: 5000,
      });

      // (c) requests view open, list focused underneath -> j does not move the row.
      await page.evaluate(async () => {
        const { openRequestsView } = await import("/plugins/requests/client/requests.js");
        openRequestsView();
      });
      await page.waitForFunction(
        "(() => { const v = document.querySelector('#requestsView'); return v && !v.hidden && !v.classList.contains('hidden'); })()",
        { timeout: 5000 },
      );
      const cBefore = await page.evaluate(async () => {
        const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
        layoutSlice.set({ focus: "list" });
        workspaceSlice.set({ selectedWorkspaceIndex: 0 });
        return { wsIndex: workspaceSlice.get().selectedWorkspaceIndex };
      });
      await page.keyboard.press("j");
      const cAfter = await page.evaluate(async () => {
        const { workspaceSlice } = await import("/js/core/state.js");
        return {
          wsIndex: workspaceSlice.get().selectedWorkspaceIndex,
          open: !document.querySelector("#requestsView").hidden,
        };
      });
      record(
        "list keys: the requests view owns j; the list row stays put",
        cAfter.open && cAfter.wsIndex === cBefore.wsIndex,
        JSON.stringify({ cBefore, cAfter }),
      );
      await page.evaluate(async () => {
        const { closeRequestsView } = await import("/plugins/requests/client/requests.js");
        closeRequestsView();
      });
      await page.waitForFunction(
        "(() => { const v = document.querySelector('#requestsView'); return !v || v.hidden || v.classList.contains('hidden'); })()",
        { timeout: 5000 },
      );
    } catch (e) {
      record("list keys: overlay ladder owns list keys", false, e.message);
    }

    // D — workspace tab strip rendered
    try {
      const tabCount = await page.$$eval("#tabs *", (els) => els.length);
      record("workspace tab strip rendered", tabCount > 0, `${tabCount} nodes in #tabs`);
    } catch (e) {
      record("workspace tab strip rendered", false, e.message);
    }

    // E — terminal spawns and xterm renders
    try {
      await page.click("#addTerminalButton");
      // Renderer-agnostic "terminal painted" signal: the DOM renderer fills
      // .xterm-rows with row divs; the WebGL renderer leaves them empty and
      // draws to a canvas under .xterm-screen instead.
      await page.waitForFunction(
        "document.querySelector('#terminalWindows .xterm') && (" +
          "document.querySelector('#terminalWindows .xterm-rows')?.children.length > 0" +
          " || !!document.querySelector('#terminalWindows .xterm-screen canvas'))",
        { timeout: 15000 },
      );
      record("terminal spawns + xterm renders", true);
      // When the run was launched with REPORT_VIEWER_WEBGL=1 (the smoke server
      // inherits env), the spawned terminal must actually be on the WebGL
      // renderer — a silent DOM fallback here would mean the flag rollout is
      // broken (addon missing, context denied, or the activation path broke).
      if (process.env.REPORT_VIEWER_WEBGL === "1") {
        const webgl = await page.evaluate(() => {
          const snap = window.__terminals ? window.__terminals() : null;
          return snap?.terminals?.[0]?.webgl ?? null;
        });
        record("webgl flag: spawned terminal is on the WebGL renderer", webgl === true, `webgl=${webgl}`);
      }
      // resize and ensure it survives
      await page.setViewport({ width: 1100, height: 760 });
      await new Promise((r) => setTimeout(r, 600));
      const stillThere = await page.$("#terminalWindows .xterm");
      record("terminal survives a resize", !!stillThere);
      const linkOpen = await page.evaluate(() => {
        const view = [...(window.__terminalViews?.values?.() || [])][0];
        const activate = view?.terminal?.options?.linkHandler?.activate;
        if (typeof activate !== "function") return { ok: false, reason: "no linkHandler" };
        const opened = [];
        let confirms = 0;
        const origOpen = window.open;
        const origConfirm = window.confirm;
        window.open = (url, target, features) => {
          opened.push({ url, target, features });
          return null;
        };
        window.confirm = () => {
          confirms += 1;
          return false;
        };
        try {
          activate(new MouseEvent("click"), "https://example.com/from-term");
        } finally {
          window.open = origOpen;
          window.confirm = origConfirm;
        }
        return {
          ok:
            opened.length === 1 &&
            opened[0].url === "https://example.com/from-term" &&
            opened[0].target === "_blank" &&
            confirms === 0,
          opened,
          confirms,
        };
      });
      record(
        "terminal OSC 8 links open a new tab without a warning",
        linkOpen.ok,
        JSON.stringify(linkOpen),
      );
      await page.setViewport({ width: 1440, height: 900 });
    } catch (e) {
      record("terminal spawns + xterm renders", false, e.message);
    }

    // E1 — an agent's provider session UUID appears live in the terminal
    // header, stays distinct from the report-viewer terminal id, and copies in
    // full even when the visible label has to ellipsize in a narrow window.
    let appMessagesAtCopy = null; // E1b: app events seen before the copy click
    try {
      const agentSessionId = "12345678-1234-4234-8234-123456789abc";
      const plainShellState = await page.evaluate(() => {
        const groups = [...document.querySelectorAll(".terminal-agent-session")];
        return { count: groups.length, allHidden: groups.every((group) => group.hidden) };
      });
      record(
        "plain shell hides agent session controls",
        plainShellState.count > 0 && plainShellState.allHidden,
        JSON.stringify(plainShellState),
      );

      const terminalId = await page.evaluate((sessionId) => {
        const view = [...window.__terminalViews.values()][0];
        if (!view?.socket) return null;
        window.__smokeCopiedAgentSessionId = null;
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value) => {
              window.__smokeCopiedAgentSessionId = value;
            },
          },
        });
        view.socket.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "terminal",
              terminal: {
                ...view.session,
                agentRecovery: { provider: "codex", sessionId },
              },
            }),
          }),
        );
        return view.sessionId;
      }, agentSessionId);
      if (!terminalId) throw new Error("no terminal socket to receive a live summary");

      await page.waitForFunction(
        ({ terminalId: id, agentSessionId: expected }) => {
          const wrapper = document.querySelector(
            `.terminal-window[data-terminal-id="${CSS.escape(id)}"]`,
          );
          const group = wrapper?.querySelector(".terminal-agent-session");
          return (
            group &&
            !group.hidden &&
            group.querySelector(".terminal-agent-session-id")?.textContent === expected
          );
        },
        { timeout: 4000 },
        { terminalId, agentSessionId },
      );

      const chrome = await page.evaluate((id) => {
        const wrapper = document.querySelector(
          `.terminal-window[data-terminal-id="${CSS.escape(id)}"]`,
        );
        const controls = wrapper?.querySelector(".terminal-controls");
        const group = wrapper?.querySelector(".terminal-agent-session");
        const label = group?.querySelector(".terminal-agent-session-id");
        const copy = group?.querySelector(".terminal-agent-session-copy");
        return {
          firstControl: controls?.firstElementChild === group,
          id: label?.textContent || null,
          idTitle: label?.title || null,
          copyType: copy?.type || null,
          copyTitle: copy?.title || null,
          copyAria: copy?.getAttribute("aria-label") || null,
        };
      }, terminalId);
      record(
        "live agent summary shows the full provider session ID beside the window buttons",
        chrome.firstControl &&
          chrome.id === agentSessionId &&
          chrome.idTitle?.includes(agentSessionId) &&
          chrome.copyType === "button" &&
          chrome.copyTitle === "Copy Codex session ID" &&
          chrome.copyAria === "Copy Codex session ID",
        JSON.stringify(chrome),
      );

      appMessagesAtCopy = await page.evaluate(() => window.__appMessages.length);
      await page.evaluate((id) => {
        document
          .querySelector(
            `.terminal-window[data-terminal-id="${CSS.escape(id)}"] .terminal-agent-session-copy`,
          )
          ?.click();
      }, terminalId);
      await page.waitForFunction(
        (expected) =>
          window.__smokeCopiedAgentSessionId === expected &&
          document.querySelector("#status")?.textContent === "Copied Codex session ID",
        { timeout: 4000 },
        agentSessionId,
      );
      record("agent session copy button copies the full UUID", true);

      await page.setViewport({ width: 1100, height: 760 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const layout = await page.evaluate(({ id, sessionId }) => {
        const view = window.__terminalViews.get(id);
        view?.socket?.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "terminal",
              terminal: {
                ...view.session,
                agentRecovery: { provider: "codex", sessionId },
              },
            }),
          }),
        );
        const wrapper = document.querySelector(
          `.terminal-window[data-terminal-id="${CSS.escape(id)}"]`,
        );
        const header = wrapper?.querySelector(".terminal-window-header")?.getBoundingClientRect();
        const label = wrapper?.querySelector(".terminal-agent-session-id")?.getBoundingClientRect();
        const copy = wrapper?.querySelector(".terminal-agent-session-copy")?.getBoundingClientRect();
        const close = wrapper?.querySelector(".terminal-close")?.getBoundingClientRect();
        const inside = (rect) =>
          rect && header && rect.left >= header.left - 1 && rect.right <= header.right + 1;
        return {
          headerWidth: header?.width || 0,
          labelWidth: label?.width || 0,
          labelInside: inside(label),
          copyInside: inside(copy),
          closeInside: inside(close),
        };
      }, { id: terminalId, sessionId: agentSessionId });
      // Under 640px the header drops the ID's text (container query) so the
      // title headline has room; the copy button still copies it.
      record(
        "agent session controls stay inside a narrow terminal header",
        (layout.headerWidth <= 640
          ? layout.labelWidth === 0
          : layout.labelWidth > 0 && layout.labelInside) &&
          layout.copyInside && layout.closeInside,
        JSON.stringify(layout),
      );

      await page.evaluate(async (id) => {
        const view = window.__terminalViews.get(id);
        if (!view) return;
        const { updateTerminalInventory } = await import("/js/terminals.js");
        updateTerminalInventory([
          {
            ...view.session,
            agentRecovery: { provider: "codex", sessionId: null },
          },
        ]);
      }, terminalId);
      await page.waitForFunction(
        (id) =>
          document.querySelector(
            `.terminal-window[data-terminal-id="${CSS.escape(id)}"] .terminal-agent-session`,
          )?.hidden === true,
        { timeout: 4000 },
        terminalId,
      );
      record("inventory refresh removes a superseded agent session ID", true);
    } catch (e) {
      record("agent session header + copy block ran to completion", false, e.message);
    } finally {
      await page.setViewport({ width: 1440, height: 900 }).catch(() => {});
    }

    // E1c — the window-descriptions plugin off (phase 3 increment 3.14): its
    // client never loads, so no window has a describe button, the server's
    // rows carry neither summary key, and a summary that does (an injected
    // one) still shows no headline and opens no hover card. Its own block
    // after E1, whose copy check must not wait while a poll replaces E1's
    // injected agent summary.
    try {
      const terminalId = await page.evaluate(() => [...window.__terminalViews.values()][0]?.sessionId || null);
      if (!terminalId) throw new Error("no terminal view");
      const describeOff = await page.evaluate(async (id) => {
        const ready = await window.__plugins.ready();
        const rows = (await (await fetch("/api/terminals")).json()).terminals || [];
        const view = window.__terminalViews.get(id);
        view.socket.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({
            type: "terminal",
            terminal: {
              ...view.session,
              agentTitle: "Fixture session name",
              windowDescription: {
                status: "ready", headline: "Fixture headline", description: "Fixture description.",
                history: [], provider: "codex", generatedAt: new Date().toISOString(), error: null,
              },
            },
          }),
        }));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const wrapper = document.querySelector(`.terminal-window[data-terminal-id="${CSS.escape(id)}"]`);
        const desc = wrapper?.querySelector(".terminal-title-desc");
        return {
          active: (ready.plugins || []).some((p) => p.id === "window-descriptions" && p.state === "active"),
          buttons: document.querySelectorAll(".window-describe").length,
          rowKeys: rows.filter((t) => Object.hasOwn(t, "windowDescription") || Object.hasOwn(t, "agentTitle")).length,
          rows: rows.length,
          descShown: Boolean(desc && !desc.hidden && desc.textContent),
          controlsText: [...(wrapper?.querySelector(".terminal-controls")?.childNodes || [])]
            .filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim()).map((n) => n.textContent),
        };
      }, terminalId);
      const titleBox = await page.$eval(
        `.terminal-window[data-terminal-id="${terminalId}"] .terminal-title`,
        (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
      );
      await page.mouse.move(titleBox.x, titleBox.y);
      await new Promise((resolve) => setTimeout(resolve, 700));
      describeOff.card = await page.evaluate(() => Boolean(document.getElementById("window-description-card")));
      await page.mouse.move(1, 1);
      record(
        "window-descriptions off: no describe button, no summary keys, no headline or hover card for a summary that has them",
        !describeOff.active && describeOff.buttons === 0 && describeOff.rows > 0 && describeOff.rowKeys === 0 &&
          !describeOff.descShown && describeOff.controlsText.length === 0 && !describeOff.card,
        JSON.stringify(describeOff),
      );
    } catch (e) {
      record("window-descriptions off block ran to completion", false, e.message);
    }

    // E1b — errors become visible, neutral status text does not. `#status`
    // stays hidden; only reportError/reportNotice (core/persistence.js) reach
    // the toast stack. E1's session-ID copy, typing `,`, and the picker's
    // "Loading…" and file count set status text only: no app event, no toast.
    const appToastSelector = ".toast-error, .toast-notice";
    try {
      if (appMessagesAtCopy === null) throw new Error("E1 never reached its session-ID copy");
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press(",");
      await page.waitForFunction("document.querySelector('#status')?.textContent === ','", { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 1200)); // the leader's 1s timeout clears it
      await page.click("#pickerButton");
      await page.waitForFunction(
        "!document.querySelector('#filePicker').hidden && document.activeElement === document.querySelector('#filePickerList')",
        { timeout: 5000 },
      );
      await page.keyboard.press("/");
      await page.waitForFunction(
        "/^(Indexed first )?\\d+ files$/.test(document.querySelector('#status')?.textContent || '')",
        { timeout: 8000 },
      );
      await page.evaluate(async () => {
        const { closePicker } = await import("/js/picker.js");
        closePicker();
      });
      const neutral = await page.evaluate(
        (sel, from) => ({
          events: window.__appMessages.slice(from),
          toasts: document.querySelectorAll(sel).length,
          statusHidden: document.querySelector("#status")?.hidden === true,
          pickerClosed: document.querySelector("#filePicker")?.hidden === true,
        }),
        appToastSelector,
        appMessagesAtCopy,
      );
      record(
        "neutral status text (session-ID copy, `,`, picker load + count) raises no toast",
        neutral.events.length === 0 && neutral.toasts === 0 && neutral.statusHidden && neutral.pickerClosed,
        JSON.stringify(neutral),
      );
    } catch (e) {
      record("neutral status text (session-ID copy, `,`, picker load + count) raises no toast", false, e.message);
      await page.evaluate(async () => {
        const { closePicker } = await import("/js/picker.js");
        closePicker();
      }).catch(() => {});
    }

    // E1c — a failed terminal create is SEEN. A forced 500 from POST
    // /api/terminals (request interception) raises one sticky error toast with
    // the server's message; a second failure inside 10s adds no copy; Dismiss
    // clears it. A reportNotice toast is not sticky (it counts down).
    {
      const forcedMessage = "Smoke: forced terminal create failure";
      const badFrom = badResponses.length;
      const errFrom = consoleErrors.length;
      let creates = 0;
      const onRequest = (request) => {
        if (request.isInterceptResolutionHandled()) return;
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/terminals") {
          creates += 1;
          request.respond({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: forcedMessage }),
          });
          return;
        }
        request.continue();
      };
      try {
        await page.setRequestInterception(true);
        page.on("request", onRequest);
        const viewsBefore = await page.evaluate(() => {
          window.__smokeErrorToasts = (msg) =>
            [...document.querySelectorAll(".toast-error")].filter(
              (el) => el.querySelector(".toast-body")?.textContent === msg,
            );
          return window.__terminalViews.size;
        });
        await page.evaluate(() => document.querySelector("#addTerminalButton")?.click());
        await page.waitForFunction(
          (msg) => window.__smokeErrorToasts(msg).length > 0,
          { timeout: 5000 },
          forcedMessage,
        );
        await page.evaluate(() => document.querySelector("#addTerminalButton")?.click());
        const deadline = Date.now() + 5000;
        while (creates < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        await page.waitForFunction(
          (msg) => window.__appMessages.filter((m) => m.type === "app:error" && m.message === msg).length >= 2,
          { timeout: 3000 },
          forcedMessage,
        );
        const shown = await page.evaluate((msg) => {
          const toasts = window.__smokeErrorToasts(msg);
          const el = toasts[0];
          return {
            count: toasts.length,
            title: el?.querySelector(".toast-title")?.textContent || null,
            sticky: el?.dataset.sticky === "1",
            role: el?.getAttribute("role") || null,
            dismiss: el?.querySelector(".toast-action")?.textContent || null,
            statusHidden: document.querySelector("#status")?.hidden === true,
            views: window.__terminalViews.size,
          };
        }, forcedMessage);
        record(
          "a failed terminal create (forced 500) shows ONE sticky error toast with the server's message",
          creates === 2 &&
            shown.count === 1 &&
            shown.title === "Couldn't create a terminal" &&
            shown.sticky &&
            shown.role === "alert" &&
            shown.dismiss === "Dismiss" &&
            shown.statusHidden &&
            shown.views === viewsBefore,
          JSON.stringify({ creates, viewsBefore, ...shown }),
        );
        await page.evaluate(
          (msg) => window.__smokeErrorToasts(msg)[0]?.querySelector(".toast-action")?.click(),
          forcedMessage,
        );
        await page.waitForFunction(
          (msg) => window.__smokeErrorToasts(msg).every((el) => el.classList.contains("dismissing")),
          { timeout: 3000 },
          forcedMessage,
        );
        record("the error toast's Dismiss clears it", true);

        const notice = await page.evaluate(async () => {
          const { reportNotice } = await import("/js/core/persistence.js");
          const { dismissToast } = await import("/js/notifications/toasts.js");
          reportNotice("Smoke notice ZNOTICE", { title: "Smoke" });
          reportNotice("Smoke notice ZNOTICE", { title: "Smoke" });
          const toasts = [...document.querySelectorAll(".toast-notice")].filter(
            (el) => el.querySelector(".toast-body")?.textContent === "Smoke notice ZNOTICE",
          );
          const out = {
            count: toasts.length,
            title: toasts[0]?.querySelector(".toast-title")?.textContent || null,
            sticky: toasts[0]?.dataset.sticky === "1",
          };
          toasts.forEach(dismissToast);
          return out;
        });
        record(
          "reportNotice shows one counting-down (not sticky) notice toast",
          notice.count === 1 && notice.title === "Smoke" && !notice.sticky,
          JSON.stringify(notice),
        );
      } catch (e) {
        record("forced terminal-create failure block (E1c) ran to completion", false, e.message);
      } finally {
        page.off("request", onRequest);
        await page.setRequestInterception(false).catch(() => {});
        // The forced 500 is this block's own fixture, not a regression.
        for (let i = badResponses.length - 1; i >= badFrom; i -= 1) {
          if (badResponses[i] === "500 /api/terminals") badResponses.splice(i, 1);
        }
        for (let i = consoleErrors.length - 1; i >= errFrom; i -= 1) {
          if (/Failed to load resource: the server responded with a status of 500/.test(consoleErrors[i])) {
            consoleErrors.splice(i, 1);
          }
        }
      }
    }

    // E1e — a file the picker fails to open is SEEN. openFileWindow rejects a
    // failed add (it used to swallow it into the hidden #status), so a forced
    // 400 from POST /api/workspaces/add-item on the picker's open-by-path
    // raises one "Couldn't open the file" error toast and opens no window.
    {
      const check = "a picked file that fails to open (forced 400 add-item) shows ONE error toast";
      const forcedMessage = "Smoke: forced add-item failure";
      const badFrom = badResponses.length;
      const errFrom = consoleErrors.length;
      let adds = 0;
      const onRequest = (request) => {
        if (request.isInterceptResolutionHandled()) return;
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/workspaces/add-item") {
          adds += 1;
          request.respond({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ error: forcedMessage }),
          });
          return;
        }
        request.continue();
      };
      try {
        await page.setRequestInterception(true);
        page.on("request", onRequest);
        const windowsBefore = await page.evaluate(() => document.querySelectorAll(".file-window").length);
        await page.click("#pickerButton");
        await page.waitForFunction(
          "!document.querySelector('#filePicker').hidden && document.activeElement === document.querySelector('#filePickerList')",
          { timeout: 5000 },
        );
        await page.keyboard.press("o");
        await page.waitForFunction("document.activeElement === document.querySelector('#filePickerOpenPath')", {
          timeout: 5000,
        });
        await page.keyboard.type(path.join(tmp.project, "note.txt"));
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          (msg) =>
            [...document.querySelectorAll(".toast-error")].some(
              (el) => el.querySelector(".toast-body")?.textContent === msg,
            ),
          { timeout: 5000 },
          forcedMessage,
        );
        const shown = await page.evaluate((msg) => {
          const toasts = [...document.querySelectorAll(".toast-error")].filter(
            (el) => el.querySelector(".toast-body")?.textContent === msg,
          );
          const out = {
            count: toasts.length,
            title: toasts[0]?.querySelector(".toast-title")?.textContent || null,
            sticky: toasts[0]?.dataset.sticky === "1",
            pickerClosed: document.querySelector("#filePicker")?.hidden === true,
            windows: document.querySelectorAll(".file-window").length,
          };
          toasts.forEach((el) => el.querySelector(".toast-action")?.click());
          return out;
        }, forcedMessage);
        record(
          check,
          adds === 1 &&
            shown.count === 1 &&
            shown.title === "Couldn't open the file" &&
            shown.sticky &&
            shown.pickerClosed &&
            shown.windows === windowsBefore,
          JSON.stringify({ adds, windowsBefore, ...shown }),
        );
      } catch (e) {
        record(check, false, `adds=${adds} ${e.message}`);
      } finally {
        page.off("request", onRequest);
        await page.setRequestInterception(false).catch(() => {});
        await page.evaluate(async () => {
          const { closePicker } = await import("/js/picker.js");
          closePicker();
        }).catch(() => {});
        // The forced 400 is this block's own fixture, not a regression.
        for (let i = badResponses.length - 1; i >= badFrom; i -= 1) {
          if (badResponses[i] === "400 /api/workspaces/add-item") badResponses.splice(i, 1);
        }
        for (let i = consoleErrors.length - 1; i >= errFrom; i -= 1) {
          if (/Failed to load resource: the server responded with a status of 400/.test(consoleErrors[i])) {
            consoleErrors.splice(i, 1);
          }
        }
      }
    }

    // E2 — rename a terminal window: the manual name persists as the terminal
    // item's title and paints via terminalTitle's custom-title map, surviving
    // the live cwd-derived recompute. Clearing reverts to the derived name.
    try {
      await page.waitForFunction(
        "window.__workspaces.list().some((ws) => (ws.items||[]).some((i) => i.type === 'terminal' && i.ref && i.ref.terminalId))",
        { timeout: 6000 },
      );
      const target = await page.evaluate(() => {
        for (const ws of window.__workspaces.list()) {
          const item = (ws.items || []).find((i) => i.type === "terminal" && i.ref && i.ref.terminalId);
          if (item) return { wsId: ws.id, itemId: item.id };
        }
        return null;
      });
      if (!target) throw new Error("no terminal item in any workspace");
      await page.evaluate(async (t) => window.__workspaces.renameItem(t.wsId, t.itemId, "My Terminal"), target);
      await page.waitForFunction(
        "[...document.querySelectorAll('#terminalWindows .terminal-title')].some((el) => el.textContent === 'My Terminal')",
        { timeout: 6000 },
      );
      record("terminal window title reflects a manual rename", true);
      await page.evaluate(async (t) => window.__workspaces.renameItem(t.wsId, t.itemId, ""), target);
      await page.waitForFunction(
        "![...document.querySelectorAll('#terminalWindows .terminal-title')].some((el) => el.textContent === 'My Terminal')",
        { timeout: 6000 },
      );
      record("clearing a terminal rename reverts to the derived title", true);
    } catch (e) {
      record("terminal window title reflects a manual rename", false, e.message);
    }

    // E3 — the DOUBLE-CLICK trigger itself: dbl-click the title, type a name,
    // Enter -> the makeRenamableTitle inline editor commits + persists it. The
    // dblclick is dispatched as the real DOM event a physical double-click emits
    // (no click-coordinate flakiness). Also guards that a background render while
    // editing does NOT drop the input (the stack-reflow focus-restore).
    const dblclick = () =>
      page.evaluate(() => {
        const el = document.querySelector(".terminal-window .terminal-title");
        if (!el) return false;
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
        return true;
      });
    try {
      await page.waitForSelector(".terminal-window .terminal-title", { timeout: 6000 });
      await dblclick();
      await page.waitForSelector(".window-title-input", { timeout: 4000 });
      // Force a background render mid-edit; the input must survive (focus-restore).
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("workspaces:changed")));
      const survived = await page.$(".window-title-input");
      record("inline edit survives a background render (stack reflow)", !!survived);
      // NB: a separate record() asserting "the render refocused the editor" was
      // tried here and REMOVED as vacuous — with terminals.js's focus-restore
      // deliberately disabled it still passed, because this window sits in the
      // move-guarded master region and the forced render never blurs it (only
      // the stack is re-appended). The restore invariant is really pinned by
      // "a fresh-file delta does not steal focus from a title edit" below, which
      // does go red under that mutation.
      await typeInTitleInput(page, ".window-title-input", "Dblclick Name");
      await page.keyboard.press("Enter");
      // Optimistic paint is immediate; also wait for the server round-trip so we
      // prove the edit PERSISTED (POST -> delta -> projection), not just painted.
      await page.waitForFunction(
        "window.__workspaces.list().some((ws) => (ws.items||[]).some((i) => i.type === 'terminal' && i.title === 'Dblclick Name'))",
        { timeout: 6000 },
      );
      const painted = await page.evaluate(() =>
        [...document.querySelectorAll(".terminal-title")].some((el) => el.textContent === "Dblclick Name"),
      );
      record("double-click title → input → Enter renames + persists", painted);
      // Escape must cancel without committing.
      await dblclick();
      await page.waitForSelector(".window-title-input", { timeout: 4000 });
      await page.type(".window-title-input", "throwaway");
      await page.keyboard.press("Escape");
      await page.waitForFunction("!document.querySelector('.window-title-input')", { timeout: 4000 });
      const cancelled = await page.evaluate(() =>
        window.__workspaces.list().every((ws) => (ws.items || []).every((i) => i.title !== "throwaway")),
      );
      record("Escape cancels the rename (no commit)", cancelled);

      // Regression (review finding): the terminal editor must seed from the RAW
      // custom name, never the rendered title's derived decoration. Force a
      // decorated header (as an exited/disconnected terminal shows) and confirm
      // the input still opens with the bare name — else " - exited" would bake in.
      const dbg = await page.evaluate(() => {
        const el = document.querySelector(".terminal-window .terminal-title");
        if (el) el.textContent = "Dblclick Name - exited";
        el?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
        return {
          titleInStack: !!document.querySelector("#terminalWindows .terminal-window .terminal-title"),
          titleInMaster: !!document.querySelector("#masterRegion .terminal-window .terminal-title"),
          editing: el?.dataset?.editing ?? null,
          inputNow: !!document.querySelector(".window-title-input"),
        };
      });
      await page.waitForSelector(".window-title-input", { timeout: 4000 }).catch(() => {});
      const seeded = await page.evaluate(() => document.querySelector(".window-title-input")?.value ?? "(no input)");
      await page.keyboard.press("Escape");
      await page.waitForFunction("!document.querySelector('.window-title-input')", { timeout: 4000 }).catch(() => {});
      record(
        "terminal editor seeds the raw name, not the ' - exited' decoration",
        seeded === "Dblclick Name",
        `seeded="${seeded}" dbg=${JSON.stringify(dbg)}`,
      );
    } catch (e) {
      // Block-scoped label — see the C2 catch above (same four-checks-one-catch
      // shape; a throw here used to masquerade as the rename check failing).
      record("terminal title-edit block (E3) ran to completion", false, e.message);
    }

    // E4 — a background delta that adds a NEW file window must NOT steal the
    // keyboard from an in-progress title edit (fresh-file promotion focus guard).
    try {
      await page.evaluate(() => {
        const el = document.querySelector(".terminal-window .terminal-title");
        el?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await page.waitForSelector(".window-title-input", { timeout: 4000 });
      await page.evaluate(() => document.querySelector(".window-title-input").focus());
      const beforeCount = await page.evaluate(() => document.querySelectorAll(".file-window").length);
      await page.evaluate(async (p) => {
        const id =
          document.querySelector("#tabs .tab.active[data-workspace-key]")?.getAttribute("data-workspace-key") ||
          window.__workspaces.list()[0]?.id;
        await window.__workspaces.addItem(id, { type: "file", ref: { path: p }, title: "renametest.md" });
      }, renameFileAbs);
      await page.waitForFunction(`document.querySelectorAll('.file-window').length > ${beforeCount}`, { timeout: 6000 });
      const keptFocus = await page.evaluate(
        () => !!document.activeElement && document.activeElement.classList.contains("window-title-input"),
      );
      await page.keyboard.press("Escape");
      record("a fresh-file delta does not steal focus from a title edit", keptFocus);
      // Cleanup: detach the extra file window so downstream tests see prior state.
      await page.evaluate(() => {
        const win = [...document.querySelectorAll(".file-window")].find(
          (w) => w.querySelector(".file-window-title")?.textContent === "renametest.md",
        );
        win?.querySelector(".window-close")?.click();
      });
      await page
        .waitForFunction(`document.querySelectorAll('.file-window').length <= ${beforeCount}`, { timeout: 4000 })
        .catch(() => {});
    } catch (e) {
      record("a fresh-file delta does not steal focus from a title edit", false, e.message);
    }

    // E5 — `gg` / `G` jump a TERMINAL's scrollback. Regression: the jump keys
    // only ever moved a file body, so on a terminal they did nothing at all; and
    // in normal mode a focused xterm consumes the keydown in its own custom
    // handler (the wrapper also stops it bubbling), so BOTH focus paths have to
    // carry the keys — the keyboard sink AND the focused terminal.
    const termScroll = (id) =>
      page.evaluate((tid) => {
        const b = window.__terminalViews.get(tid).terminal.buffer.active;
        return { viewportY: b.viewportY, baseY: b.baseY };
      }, id);
    let jumpTermId = null;
    try {
      jumpTermId = await page.evaluate(() => {
        const view = [...window.__terminalViews.values()][0];
        return view ? view.sessionId : null;
      });
      if (!jumpTermId) throw new Error("no terminal view");
      // Deterministic scrollback: write straight into the viewer's buffer (gg/G
      // act on xterm's scrollback, so no pty round-trip is needed).
      await page.evaluate(
        (tid) =>
          new Promise((resolve) => {
            const view = window.__terminalViews.get(tid);
            const lines = Array.from({ length: 300 }, (_, i) => `scrollback ${i}`).join("\r\n");
            view.terminal.write(`\r\n${lines}\r\n`, resolve);
          }),
        jumpTermId,
      );
      const seeded = await termScroll(jumpTermId);
      if (!(seeded.baseY > 0)) throw new Error(`no scrollback to jump: ${JSON.stringify(seeded)}`);
    } catch (e) {
      record("terminal seeded with scrollback for the jump keys", false, e.message);
      jumpTermId = null;
    }

    const atTop = (tid) => window.__terminalViews.get(tid).terminal.buffer.active.viewportY === 0;
    const atBottom = (tid) => {
      const b = window.__terminalViews.get(tid).terminal.buffer.active;
      return b.viewportY === b.baseY;
    };
    // Path 1 — the global key router (keyboard sink focused, terminal active).
    if (jumpTermId) {
      try {
        await page.evaluate((tid) => {
          window.__terminalViews.get(tid).wrapper.click();
          document.querySelector("#keyboardSink").focus();
        }, jumpTermId);
        await page.keyboard.press("g");
        await page.keyboard.press("g");
        await page.waitForFunction(atTop, { timeout: 4000 }, jumpTermId);
        // Real Shift+G — `press("G")` alone leaves shiftKey false, and
        // normalizedKey reads the modifier, not the character.
        await page.keyboard.down("Shift");
        await page.keyboard.press("g");
        await page.keyboard.up("Shift");
        await page.waitForFunction(atBottom, { timeout: 4000 }, jumpTermId);
        record("gg/G jump the terminal's scrollback (keyboard sink focused)", true);
      } catch (e) {
        const st = await termScroll(jumpTermId).catch(() => null);
        record("gg/G jump the terminal's scrollback (keyboard sink focused)", false, `${JSON.stringify(st)} ${e.message}`);
      }
    }
    // Path 2 — normal mode with the xterm itself holding DOM focus: the keys go
    // through terminals.js's custom key handler, never the document router.
    if (jumpTermId) {
      try {
        await page.evaluate((tid) => window.__terminalViews.get(tid).terminal.focus(), jumpTermId);
        await page.keyboard.press("g");
        await page.keyboard.press("g");
        await page.waitForFunction(atTop, { timeout: 4000 }, jumpTermId);
        // Real Shift+G — `press("G")` alone leaves shiftKey false, and
        // normalizedKey reads the modifier, not the character.
        await page.keyboard.down("Shift");
        await page.keyboard.press("g");
        await page.keyboard.up("Shift");
        await page.waitForFunction(atBottom, { timeout: 4000 }, jumpTermId);
        record("gg/G jump the terminal's scrollback (xterm focused, normal mode)", true);
      } catch (e) {
        const st = await page.evaluate((tid) => {
          const view = window.__terminalViews.get(tid);
          const b = view.terminal.buffer.active;
          return {
            viewportY: b.viewportY,
            baseY: b.baseY,
            vimMode: window.__terminals().vimMode,
            focused: view.body.contains(document.activeElement),
          };
        }, jumpTermId).catch(() => null);
        record("gg/G jump the terminal's scrollback (xterm focused, normal mode)", false, `${JSON.stringify(st)} ${e.message}`);
      }
      // Leave the terminal parked at the bottom and the keyboard back on the
      // sink so downstream blocks see the usual state.
      await page.evaluate(() => document.querySelector("#keyboardSink").focus());
    }
    // Path 3 — the same keys right after the grid GROWS, before xterm's next
    // frame. xterm scrolls relative to its scrollbar element and re-syncs that
    // element only on the next animation frame after a resize, so keys in that
    // window landed rows off (gg left the view at row 28: the load-dependent
    // failure of Path 1, when E4's layout resize arrived after the seed). A
    // local resize and synthetic keys through the real router run in ONE task,
    // so no frame can intervene; the original size is restored before return.
    if (jumpTermId) {
      try {
        const r = await page.evaluate((tid) => {
          const view = window.__terminalViews.get(tid);
          const t = view.terminal;
          const b = t.buffer.active;
          const sink = document.querySelector("#keyboardSink");
          const key = (k, code, shiftKey = false) =>
            sink.dispatchEvent(new KeyboardEvent("keydown", { key: k, code, shiftKey, bubbles: true, cancelable: true }));
          view.wrapper.click();
          sink.focus();
          const rows = t.rows;
          const base0 = b.baseY;
          try {
            t.resize(t.cols, rows + 28);
            // Self-test: the growth pulled rows out of scrollback, so stock
            // xterm's scrollbar is now 28 rows ahead of the buffer.
            const pulled = base0 - b.baseY;
            key("g", "KeyG");
            key("g", "KeyG");
            const top = b.viewportY;
            key("G", "KeyG", true);
            const bottom = [b.viewportY, b.baseY];
            t.resize(t.cols, rows + 40); // grow again from the bottom
            key("k", "KeyK");
            return { pulled, top, bottom, up: [b.viewportY, b.baseY] };
          } finally {
            t.resize(t.cols, rows);
            key("G", "KeyG", true);
          }
        }, jumpTermId);
        record(
          "gg/G/k land right after the terminal grid grows (no frame between)",
          r.pulled === 28 && r.top === 0 && r.bottom[0] === r.bottom[1] && r.up[0] === r.up[1] - 3,
          JSON.stringify(r),
        );
      } catch (e) {
        record("gg/G/k land right after the terminal grid grows (no frame between)", false, e.message);
      }
      await page.evaluate(() => document.querySelector("#keyboardSink").focus());
    }
    // Path 4 — a leftover `g` timer must not eat the next chord. A lone g waits
    // 900ms for its partner; the timer armed by an earlier chord's first g used
    // to survive the chord and clear a later chord's pending g between its two
    // presses (Path 2's flake under load: Path 1's timer firing mid-chord).
    // Timers fire in deadline order, so the sleeps put chord 1's deadline
    // between chord 2's presses however loaded the machine is.
    if (jumpTermId) {
      try {
        const r = await page.evaluate(async (tid) => {
          const view = window.__terminalViews.get(tid);
          const b = view.terminal.buffer.active;
          const sink = document.querySelector("#keyboardSink");
          const key = (shiftKey = false) =>
            sink.dispatchEvent(new KeyboardEvent("keydown", { key: shiftKey ? "G" : "g", code: "KeyG", shiftKey, bubbles: true, cancelable: true }));
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          view.wrapper.click();
          sink.focus();
          key();
          key();
          const first = b.viewportY;
          key(true);
          await sleep(850);
          key();
          await sleep(100); // chord 1's 900ms deadline passes here
          key();
          const second = b.viewportY;
          key(true);
          return { first, second, base: b.baseY };
        }, jumpTermId);
        record("a leftover g timer does not eat the next gg chord", r.first === 0 && r.second === 0, JSON.stringify(r));
      } catch (e) {
        record("a leftover g timer does not eat the next gg chord", false, e.message);
      }
      await page.evaluate(() => document.querySelector("#keyboardSink").focus());
    }

    // E5b — uiscale.js emits `ui-scale:changed` instead of reaching down into
    // terminals.js; the terminals subscriber reshapes every
    // xterm's fontSize + refits. Pins the subscriber side; the CSS side
    // (--ui-scale-inv) is covered by the check at ~:6160-6216.
    try {
      const twoFrames = () =>
        page.evaluate(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        );
      await page.evaluate(() =>
        window.dispatchEvent(
          new CustomEvent("ui-scale:changed", { detail: { scale: 1.5, fontSize: 18 } }),
        ),
      );
      await twoFrames();
      const res = await page.evaluate(() => {
        const views = [...window.__terminalViews.values()].filter((v) => v.terminal);
        return {
          count: views.length,
          allEighteen: views.every((v) => v.terminal.options.fontSize === 18),
        };
      });
      record(
        "ui-scale:changed reshapes every terminal's fontSize",
        res.count > 0 && res.allEighteen,
        JSON.stringify(res),
      );
      // Restore with the LIVE values — the headless page may have auto-selected a
      // non-1 scale, so a hardcoded 12 would desync every view from uiScaleValue
      // for the rest of the run and perturb later geometry checks.
      await page.evaluate(async () => {
        const { uiScaleValue, terminalFontSize } = await import("/js/uiscale.js");
        window.dispatchEvent(
          new CustomEvent("ui-scale:changed", {
            detail: { scale: uiScaleValue, fontSize: terminalFontSize() },
          }),
        );
      });
      await twoFrames();
    } catch (e) {
      record("ui-scale:changed reshapes every terminal's fontSize", false, e.message);
    }

    // E6 — the non-zsh notice (phase 0 increment 0.7d): a terminal summary whose
    // shell is not zsh shows "Shell integration … needs zsh" once per browser;
    // zsh, and a summary without `shell` (an old server), show none. Driven
    // through updateTerminalInventory (every summary's way in) with this page's
    // real terminals, their ids unchanged, then the real list put back.
    try {
      const res = await page.evaluate(async () => {
        const { terminalsSlice } = await import("/js/core/state.js");
        const { updateTerminalInventory } = await import("/js/terminals.js");
        const key = "report-viewer-non-zsh-notice-v1";
        const notices = [];
        const onNotice = (event) => { if (/needs zsh/.test(event.detail?.message || "")) notices.push(event.detail.message); };
        window.addEventListener("app:notice", onNotice);
        const real = terminalsSlice.get().allTerminals;
        const realShells = real.map((terminal) => terminal.shell);
        const withShell = (shell) => real.map((terminal, i) => (i === 0 ? { ...terminal, shell } : terminal));
        const keyAtStart = localStorage.getItem(key);
        try {
          updateTerminalInventory(withShell("/bin/zsh"));
          const afterZsh = notices.length;
          updateTerminalInventory(real.map(({ shell, ...rest }) => rest));
          const afterOld = notices.length;
          updateTerminalInventory(withShell("/bin/bash"));
          updateTerminalInventory(withShell("/usr/local/bin/fish"));
          return { count: real.length, realShells, keyAtStart, afterZsh, afterOld, notices, keyAfter: localStorage.getItem(key) };
        } finally {
          updateTerminalInventory(real);
          window.removeEventListener("app:notice", onNotice);
        }
      });
      record(
        "non-zsh notice: once for a bash terminal, none for zsh or a summary without a shell",
        res.count > 0 && res.realShells.every((shell) => /\/zsh$/.test(shell || "")) && res.keyAtStart === null &&
          res.afterZsh === 0 && res.afterOld === 0 && res.notices.length === 1 &&
          res.notices[0] === "Shell integration (agent status, cwd, hooks) needs zsh; this bash terminal works without it." &&
          res.keyAfter === "1",
        JSON.stringify(res),
      );
    } catch (e) {
      record("non-zsh notice: once for a bash terminal, none for zsh or a summary without a shell", false, e.message);
    }

    // E6b — the degraded-agent badge (phase 3 increment 3.23): a summary whose
    // agentSupport.level is "degraded" shows a "degraded" badge at the end of
    // that window's title row, the reason as its title; "ok", "untested" and a
    // summary without the field (an older server) show none, and the headline
    // stays the title's next sibling. Driven through updateTerminalInventory
    // with this page's real terminals in one evaluate, then the list put back.
    {
      const label = "degraded agent badge: only for level degraded, reason as its title, inside the header";
      try {
        const res = await page.evaluate(async () => {
          const { terminalsSlice } = await import("/js/core/state.js");
          const { updateTerminalInventory } = await import("/js/terminals.js");
          const real = terminalsSlice.get().allTerminals;
          const target = real.find((terminal) => window.__terminalViews.has(terminal?.id));
          if (!target) return { error: "no terminal with a view" };
          const reason = "Codex 0.150.0 is below the known-broken floor 0.155.0";
          const withSupport = (agentSupport) =>
            real.map((terminal) => (terminal === target ? { ...terminal, agentSupport } : terminal));
          const badges = () => [...document.querySelectorAll(".terminal-agent-support")];
          const shown = () => badges().filter((badge) => !badge.hidden && badge.getBoundingClientRect().width > 0).length;
          const wrapper = document.querySelector(`.terminal-window[data-terminal-id="${CSS.escape(target.id)}"]`);
          const badge = wrapper?.querySelector(".terminal-agent-support");
          try {
            const out = { views: window.__terminalViews.size, badges: badges().length, atLoad: shown() };
            updateTerminalInventory(real.map(({ agentSupport, ...rest }) => rest));
            out.absent = shown();
            updateTerminalInventory(withSupport({ version: "0.164.0", level: "ok", reason: "Codex 0.164.0 is tested" }));
            out.ok = shown();
            updateTerminalInventory(
              withSupport({ version: "0.170.0", level: "untested", reason: "Codex 0.170.0 is newer than the tested 0.164.0" }),
            );
            out.untested = shown();
            updateTerminalInventory(withSupport({ version: "0.150.0", level: "degraded", reason }));
            const header = wrapper?.querySelector(".terminal-window-header")?.getBoundingClientRect();
            const rect = badge?.getBoundingClientRect();
            const title = wrapper?.querySelector(".terminal-title");
            Object.assign(out, {
              degraded: shown(),
              text: badge?.textContent || null,
              title: badge?.title || null,
              inRow: badge?.parentElement?.classList.contains("terminal-title-row") === true,
              last: badge?.parentElement?.lastElementChild === badge ||
                badge?.nextElementSibling?.classList.contains("terminal-geom-chip") === true,
              headlineNext: title?.nextElementSibling?.classList.contains("terminal-title-desc") === true,
              inside: Boolean(rect && header && rect.width > 0 && rect.left >= header.left - 1 && rect.right <= header.right + 1 &&
                rect.top >= header.top - 1 && rect.bottom <= header.bottom + 1),
              color: badge ? getComputedStyle(badge).color : null,
            });
            updateTerminalInventory(withSupport({ version: "0.150.0", level: "degraded" }));
            out.noReasonTitle = badge?.title || null;
            updateTerminalInventory(real);
            out.restored = shown();
            out.restoredTitle = badge?.title ?? null;
            return { reason, ...out };
          } finally {
            updateTerminalInventory(real);
          }
        });
        const peach = await page.evaluate(() => {
          const swatch = document.createElement("span");
          swatch.style.color = "var(--accent-warn)";
          document.body.append(swatch);
          const color = getComputedStyle(swatch).color;
          swatch.remove();
          return color;
        });
        record(
          label,
          !res.error && res.views > 0 && res.badges > 0 && res.atLoad === 0 &&
            res.absent === 0 && res.ok === 0 && res.untested === 0 && res.degraded === 1 &&
            res.text === "degraded" && res.title === res.reason && res.inRow && res.last &&
            res.headlineNext && res.inside && res.color === peach &&
            res.noReasonTitle === "This agent CLI is degraded" && res.restored === 0 && res.restoredTitle === "",
          JSON.stringify({ ...res, peach }),
        );
      } catch (e) {
        record(label, false, e.message);
      }
    }

    // E6c — the shell integration badge (phase 3 increment 3.24): a summary
    // whose shellIntegration.state is "unsupported" shows "shell integration:
    // zsh only — activity and hooks limited" in that window's title row, before
    // the degraded badge (which stays last), Phase 0's notice sentence as its
    // title; "active", "pending" and a summary without the field (an older
    // server) show none. Driven like E6b, then the list put back.
    {
      const label = "shell integration badge: only for state unsupported, Phase 0's sentence as its title, before the degraded badge";
      try {
        const res = await page.evaluate(async () => {
          const { terminalsSlice } = await import("/js/core/state.js");
          const { updateTerminalInventory } = await import("/js/terminals.js");
          const real = terminalsSlice.get().allTerminals;
          const target = real.find((terminal) => window.__terminalViews.has(terminal?.id));
          if (!target) return { error: "no terminal with a view" };
          const withIntegration = (shellIntegration, extra = {}) =>
            real.map((terminal) => (terminal === target ? { ...terminal, ...extra, shellIntegration } : terminal));
          const shown = () => [...document.querySelectorAll(".terminal-shell-integration")]
            .filter((badge) => !badge.hidden && badge.getBoundingClientRect().width > 0).length;
          const wrapper = document.querySelector(`.terminal-window[data-terminal-id="${CSS.escape(target.id)}"]`);
          const badge = wrapper?.querySelector(".terminal-shell-integration");
          try {
            const out = { atLoad: shown(), loadState: target.shellIntegration?.state ?? null };
            updateTerminalInventory(real.map(({ shellIntegration, ...rest }) => rest));
            out.absent = shown();
            updateTerminalInventory(withIntegration({ shell: "zsh", state: "active" }));
            out.active = shown();
            updateTerminalInventory(withIntegration({ shell: "zsh", state: "pending" }));
            out.pending = shown();
            updateTerminalInventory(withIntegration({ shell: "bash", state: "unsupported" }, {
              agentSupport: { version: "0.150.0", level: "degraded", reason: "fixture" },
            }));
            const header = wrapper?.querySelector(".terminal-window-header")?.getBoundingClientRect();
            const rect = badge?.getBoundingClientRect();
            Object.assign(out, {
              unsupported: shown(),
              text: badge?.textContent || null,
              title: badge?.title || null,
              beforeDegraded: badge?.nextElementSibling?.classList.contains("terminal-agent-support") === true,
              inside: Boolean(rect && header && rect.width > 0 && rect.right <= header.right + 1 &&
                rect.top >= header.top - 1 && rect.bottom <= header.bottom + 1),
            });
            updateTerminalInventory(real);
            out.restored = shown();
            out.restoredTitle = badge?.title ?? null;
            return out;
          } finally {
            updateTerminalInventory(real);
          }
        });
        record(
          label,
          !res.error && res.atLoad === 0 && res.loadState === "active" && res.absent === 0 && res.active === 0 &&
            res.pending === 0 && res.unsupported === 1 && res.text === "shell integration: zsh only — activity and hooks limited" &&
            res.title === "Shell integration (agent status, cwd, hooks) needs zsh; this bash terminal works without it." &&
            res.beforeDegraded && res.inside && res.restored === 0 && res.restoredTitle === "",
          JSON.stringify(res),
        );
      } catch (e) {
        record(label, false, e.message);
      }
    }

    // F — the xterm render-pause neutralization holds. Regression guard for the
    // "type in Claude, see nothing, scroll to reveal" bug: xterm pauses ALL
    // painting when its IntersectionObserver reports the screen element as
    // off-viewport (which fires spuriously here under the UI-scale CSS zoom and
    // the scrollable window-pool). neutralizeXtermRenderStalls (core/util.js)
    // must pin _isPaused false so even a reported-off-screen terminal keeps
    // painting.
    try {
      const out = await page.evaluate(() => {
        const v = window.__terminalViews && [...window.__terminalViews.values()][0];
        const rs = v?.terminal?._core?._renderService;
        if (!rs) return { ok: false, reason: "no render service" };
        const before = rs._isPaused;
        // Drive the exact condition that used to strand output: tell the render
        // service its screen element is not intersecting the viewport.
        rs._handleIntersectionChange?.({ isIntersecting: false, intersectionRatio: 0 });
        const afterOffscreen = rs._isPaused;
        return { ok: true, before, afterOffscreen };
      });
      record(
        "terminal render-pause neutralized (paints even when reported off-screen)",
        out.ok && out.before === false && out.afterOffscreen === false,
        JSON.stringify(out),
      );
    } catch (e) {
      record("terminal render-pause neutralized (paints even when reported off-screen)", false, e.message);
    }

    // F2 — terminal completion toasts carry the exact agent id. Manually
    // switching to that terminal is the same read gesture as clicking its toast:
    // retire only the matching popup, immediately, and leave unrelated work
    // visible. Drive the real window:active-changed composition path.
    try {
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const { layoutSlice } = await import("/js/core/state.js");
        const { setActiveWindow } = await import("/js/window.js");
        const { showNotification } = await import("/js/notifications/toasts.js");
        const target = [...window.__terminalViews.values()][0];
        if (!target) return { error: "no terminal view" };
        const original = { ...layoutSlice.get().activeWindow };
        const targetId = `agent:${target.sessionId}`;
        const unrelatedId = "agent:unrelated-smoke";

        // Force a real active-window transition even when the fixture happened
        // to start on this terminal already.
        setActiveWindow({ type: null, terminalId: null, fileId: null }, { focus: false });
        showNotification({
          title: "Target terminal complete",
          kind: "work",
          notificationId: targetId,
        });
        showNotification({
          title: "Other terminal complete",
          kind: "work",
          notificationId: unrelatedId,
        });
        const before = [...document.querySelectorAll(".toast")]
          .map((toast) => toast.dataset.notificationId)
          .filter(Boolean);

        setActiveWindow(
          { type: "terminal", terminalId: target.sessionId },
          { focus: false },
        );
        await sleep(250);
        const after = [...document.querySelectorAll(".toast")]
          .map((toast) => toast.dataset.notificationId)
          .filter(Boolean);
        document.querySelector(
          `.toast[data-notification-id="${unrelatedId}"]`,
        )?.remove();
        setActiveWindow(original, { focus: false });
        return { targetId, unrelatedId, before, after };
      });
      record(
        "focusing a terminal immediately retires only its matching notification",
        !r.error &&
          r.before.includes(r.targetId) &&
          r.before.includes(r.unrelatedId) &&
          !r.after.includes(r.targetId) &&
          r.after.includes(r.unrelatedId),
        JSON.stringify(r),
      );
    } catch (e) {
      record(
        "focusing a terminal immediately retires only its matching notification",
        false,
        e.message,
      );
    }

    // F3 — the unified agent path is the one truthful focused-tab replacement
    // for server-native alerts. It stays quiet when the terminal is genuinely
    // visible, renders waiting alerts while a top-level surface covers it, and
    // acknowledges that alert when the covering surface closes even though the
    // remembered active-window id never changed.
    try {
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, timeoutMs = 3000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const value = await predicate();
            if (value) return value;
            await sleep(25);
          }
          return null;
        };
        const { terminalsSlice } = await import("/js/core/state.js");
        const { setActiveWindow } = await import("/js/window.js");
        const target = [...window.__terminalViews.values()][0];
        if (!target) return { error: "no terminal view" };
        const notificationId = `agent:${target.sessionId}`;
        const overlay = document.querySelector("#toolFrameOverlay");
        const setActivity = (state) => fetch("/api/notifications/_test/agent-activity", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: target.sessionId, state }),
        });
        const notificationState = async () => {
          const response = await fetch("/api/notifications?source=agent");
          const payload = await response.json();
          return payload.notifications.find((entity) => entity.id === notificationId)?.state;
        };
        const hasToast = () => Boolean(document.querySelector(
          `.toast[data-notification-id="${notificationId}"]`,
        ));

        overlay.hidden = true;
        setActiveWindow(
          { type: "terminal", terminalId: target.sessionId },
          { focus: false },
        );
        await setActivity("idle");
        await sleep(30);
        await setActivity("waiting");
        const visibleState = await waitFor(async () =>
          (await notificationState()) === "read" ? "read" : null,
        );
        const visibleToast = hasToast();

        await setActivity("idle");
        await sleep(30);
        overlay.hidden = false;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        await setActivity("waiting");
        const coveredToast = await waitFor(() => hasToast());
        overlay.hidden = true;
        const clearedOnReveal = await waitFor(() => !hasToast());
        const revealedState = await waitFor(async () =>
          (await notificationState()) === "read" ? "read" : null,
        );
        await setActivity("idle");
        await fetch("/api/tasks/_test/hot-resume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ terminalId: target.sessionId }),
        });
        const settledIdle = await waitFor(
          () => terminalsSlice.get().allTerminals.find(
            (terminal) => terminal.id === target.sessionId,
          )?.activity?.state === "idle",
          5000,
        );
        const hotCleared = await waitFor(() => !document.querySelector(
          `.wake-strip-row[data-term="${target.sessionId}"]`,
        ));
        await sleep(100);
        return {
          visibleState,
          visibleToast,
          coveredToast: Boolean(coveredToast),
          clearedOnReveal: Boolean(clearedOnReveal),
          revealedState,
          settledIdle: Boolean(settledIdle),
          hotCleared: Boolean(hotCleared),
        };
      });
      record(
        "agent alerts match real terminal visibility and clear when a covering view closes",
        !r.error &&
          r.visibleState === "read" &&
          !r.visibleToast &&
          r.coveredToast &&
          r.clearedOnReveal &&
          r.revealedState === "read" &&
          r.settledIdle &&
          r.hotCleared,
        JSON.stringify(r),
      );
    } catch (e) {
      record(
        "agent alerts match real terminal visibility and clear when a covering view closes",
        false,
        e.message,
      );
    }

    // F3b — the same reveal for a page a plugin renders after the boot (the
    // linear plugin's Plan, markup.js since 4.28b): app.js arms the reveal
    // observer before the plugins load, so it must still see Plan close.
    {
      const planRevealCheck = "an agent alert raised while Plan (a plugin-rendered page) covers the pool clears when Plan closes";
      try {
        const r = await page.evaluate(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const waitFor = async (predicate, timeoutMs = 3000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              const value = await predicate();
              if (value) return value;
              await sleep(25);
            }
            return null;
          };
          await window.__plugins.ready();
          const { setActiveWindow } = await import("/js/window.js");
          const { pluginHost } = await import("/js/core/plugin-host.js");
          const plan = pluginHost.pages.get("linear-plan");
          const target = [...window.__terminalViews.values()][0];
          if (!plan || !target) return { error: `plan page ${Boolean(plan)}, terminal ${Boolean(target)}` };
          const notificationId = `agent:${target.sessionId}`;
          const setActivity = (state) => fetch("/api/notifications/_test/agent-activity", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: target.sessionId, state }),
          });
          const notificationState = async () => {
            const payload = await (await fetch("/api/notifications?source=agent")).json();
            return payload.notifications.find((entity) => entity.id === notificationId)?.state;
          };
          const hasToast = () => Boolean(document.querySelector(
            `.toast[data-notification-id="${notificationId}"]`,
          ));
          setActiveWindow({ type: "terminal", terminalId: target.sessionId }, { focus: false });
          await setActivity("idle");
          await sleep(30);
          plan.open();
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const covered = document.querySelector("#linearPlanView")?.hidden === false;
          await setActivity("waiting");
          const coveredToast = Boolean(await waitFor(() => hasToast()));
          plan.close({ restoreFocus: false });
          const clearedOnReveal = Boolean(await waitFor(() => !hasToast()));
          const revealedState = await waitFor(async () => ((await notificationState()) === "read" ? "read" : null));
          // Leave the terminal as F3 does: idle, its WAKE hot item resumed.
          await setActivity("idle");
          await fetch("/api/tasks/_test/hot-resume", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ terminalId: target.sessionId }),
          });
          const hotCleared = Boolean(await waitFor(() => !document.querySelector(
            `.wake-strip-row[data-term="${target.sessionId}"]`,
          )));
          await sleep(100);
          return { covered, coveredToast, clearedOnReveal, revealedState, hotCleared, planOpen: plan.isOpen() };
        });
        record(planRevealCheck,
          !r.error && r.covered && r.coveredToast && r.clearedOnReveal && r.revealedState === "read" && r.hotCleared && !r.planOpen,
          JSON.stringify(r));
      } catch (e) {
        record(planRevealCheck, false, e.message);
      }
    }

    // G — notification widgets render
    try {
      const widgets = await page.evaluate(() => {
        const ids = ["linearWidget", "slackWidget", "gmailWidget", "gcalWidget", "usageBar", "notifWatchdog", "agentStopsWidget"];
        return ids.map((id) => ({ id, present: !!document.getElementById(id) }));
      });
      const missing = widgets.filter((w) => !w.present).map((w) => w.id);
      record("notification widgets render", missing.length === 0, missing.length ? `missing: ${missing.join(",")}` : `${widgets.length} present`);
    } catch (e) {
      record("notification widgets render", false, e.message);
    }

    // G0 — usage cards trade the visible provider header for a credit row whose
    // visible detail stays a reset countdown; exact amounts live in its tooltip.
    try {
      await page.waitForFunction(
        () => document.querySelectorAll("#usageBar .usage-prov").length === 3,
        { timeout: 4000 },
      );
      const usage = await page.evaluate(() => {
        const creditAmount = (value, currency) => {
          const number = Number(value);
          const prefix = currency === "USD" ? "$" : "";
          return `${prefix}${number.toLocaleString(undefined, {
            minimumFractionDigits: currency ? 2 : 0,
            maximumFractionDigits: currency ? 2 : 3,
          })}${currency && currency !== "USD" ? ` ${currency}` : ""}`;
        };
        const card = (selector) => {
          const element = document.querySelector(selector);
          return {
            aria: element?.getAttribute("aria-label"),
            rows: Array.from(element?.querySelectorAll(".usage-line") ?? []).map(
              (row) => {
                const label = row.querySelector(".usage-win");
                const pct = row.querySelector(".usage-pct");
                const detail = row.querySelector(".usage-reset");
                return {
                  label: label?.textContent,
                  pct: pct?.textContent,
                  detail: detail?.textContent,
                  title: row.getAttribute("title"),
                  accessible: row.getAttribute("aria-label"),
                  visualHidden: [label, pct, detail].every(
                    (cell) => cell?.getAttribute("aria-hidden") === "true",
                  ),
                  labelLeft: label?.getBoundingClientRect().left,
                  pctRight: pct?.getBoundingClientRect().right,
                  detailRight: detail?.getBoundingClientRect().right,
                };
              },
            ),
          };
        };
        return {
          hasVisibleName: Boolean(document.querySelector("#usageBar .usage-name")),
          codex: card("#usageBar .usage-codex"),
          claude: card("#usageBar .usage-claude"),
          cursor: card("#usageBar .usage-cursor"),
          exactCredits: {
            codex: `${creditAmount(13200.5, null)} of ${creditAmount(40000, null)}`,
            claude: `${creditAmount(1234.5, "USD")} of ${creditAmount(5000, "USD")}`,
            cursorIncluded: `${creditAmount(300, "USD")} of ${creditAmount(1250, "USD")}`,
            cursorExtra: "$30",
            cursorCap: `${creditAmount(600, "USD")} of ${creditAmount(1000, "USD")}`,
          },
        };
      });
      const codexCredit = usage.codex.rows[2];
      const claudeCredit = usage.claude.rows[2];
      const cursorIncluded = usage.cursor.rows[0];
      const cursorExtra = usage.cursor.rows[1];
      const cursorCap = usage.cursor.rows[2];
      const columnAligned = (rows, key) => {
        const values = rows.map((row) => row[key]);
        return (
          values.length > 1 &&
          values.every(Number.isFinite) &&
          Math.max(...values) - Math.min(...values) < 1
        );
      };
      const codexMain = usage.codex.rows.slice(0, 3);
      const claudeMain = usage.claude.rows.slice(0, 3);
      const cursorMain = usage.cursor.rows.slice(0, 3);
      const claudeCost = usage.claude.rows.slice(3);
      record(
        "usage cards show aligned credit resets with exact amounts on hover",
        !usage.hasVisibleName &&
          usage.codex.aria === "codex usage" &&
          usage.claude.aria === "claude usage" &&
          usage.cursor.aria === "cursor usage" &&
          codexMain.map((row) => row.label).join(",") === "5h,wk,cr" &&
          claudeMain.map((row) => row.label).join(",") === "5h,wk,cr" &&
          cursorMain.map((row) => row.label).join(",") === "in,ex,tm" &&
          cursorMain.map((row) => row.pct).join(",") === "24%,$30,60%" &&
          cursorIncluded?.title?.includes("included usage") &&
          cursorIncluded?.title?.includes(usage.exactCredits.cursorIncluded) &&
          cursorIncluded?.accessible === cursorIncluded?.title &&
          cursorIncluded?.visualHidden &&
          cursorExtra?.title?.includes("extra spend") &&
          cursorExtra?.title?.includes(usage.exactCredits.cursorExtra) &&
          cursorExtra?.accessible === cursorExtra?.title &&
          cursorExtra?.visualHidden &&
          cursorCap?.title?.includes("team cap") &&
          cursorCap?.title?.includes(usage.exactCredits.cursorCap) &&
          cursorCap?.accessible === cursorCap?.title &&
          cursorCap?.visualHidden &&
          codexCredit?.pct === "33%" &&
          codexCredit?.detail === "7d" &&
          codexCredit?.title?.includes(usage.exactCredits.codex) &&
          codexCredit?.title?.includes(", resets ") &&
          codexCredit?.accessible === codexCredit?.title &&
          codexCredit?.visualHidden &&
          claudeCredit?.pct === "25%" &&
          claudeCredit?.detail === "–" &&
          claudeCredit?.title?.includes("shared organization credits this month") &&
          claudeCredit?.title?.includes(usage.exactCredits.claude) &&
          claudeCredit?.title?.includes("reset time unavailable") &&
          claudeCredit?.accessible === claudeCredit?.title &&
          claudeCredit?.visualHidden &&
          ["labelLeft", "pctRight", "detailRight"].every(
            (key) =>
              columnAligned(codexMain, key) &&
              columnAligned(claudeMain, key) &&
              columnAligned(cursorMain, key),
          ) &&
          ["labelLeft", "pctRight"].every((key) =>
            columnAligned(claudeCost, key),
          ),
        JSON.stringify(usage),
      );
    } catch (e) {
      record(
        "usage cards show aligned credit resets with exact amounts on hover",
        false,
        e.message,
      );
    }

    // G0b — monthly analytics supplies consumed credits without a monthly cap.
    // Keep the amount and reset countdown visible, with source freshness on hover.
    try {
      const usage = await page.evaluate(async () => {
        const { startUsagePolling } = await import("/plugins/usage/client/bar.js");
        const previous = window.__usageFixture.codex.credits;
        const asOf = "2030-09-04T23:00:00Z";
        const readCredit = () => {
          const row = document.querySelectorAll("#usageBar .usage-codex .usage-line")[2];
          return {
            value: row?.querySelector(".usage-pct")?.textContent,
            detail: row?.querySelector(".usage-reset")?.textContent,
            title: row?.getAttribute("title"),
            accessible: row?.getAttribute("aria-label"),
          };
        };
        const render = async (credits) => {
          window.__usageFixture.codex.credits = credits;
          await new Promise((resolve, reject) => {
            const observer = new MutationObserver(() => {
              clearTimeout(timeout);
              observer.disconnect();
              resolve();
            });
            const timeout = setTimeout(() => {
              observer.disconnect();
              reject(new Error("usage fixture did not render"));
            }, 2000);
            observer.observe(document.querySelector("#usageBar"), { childList: true });
            startUsagePolling();
          });
          return readCredit();
        };
        const credits = {
          pct: null, used: 12345.67891, limit: null, currency: null,
          month: "2030-09", source: "codex-usage-analytics", asOf,
          resetsAt: new Date(Date.now() + 5 * 24 * 60 * 60_000).toISOString(),
        };
        try {
          const amount = await render(credits);
          const zero = await render({
            ...credits, used: 0, asOf: "invalid",
            // Stay clear of the 60-minute boundary while checking the hour unit.
            resetsAt: new Date(Date.now() + 70 * 60_000).toISOString(),
          });
          return {
            amount, zero,
            expectedExact: `${(12345.67891).toLocaleString(undefined, { maximumFractionDigits: 3 })} credits used this month`,
            expectedAsOf: new Date(asOf).toLocaleString(),
          };
        } finally {
          await render(previous);
        }
      });
      record(
        "monthly Codex credits show consumed amount, reset countdown and source freshness without inventing a cap",
        usage.amount.value === "12.3k" && usage.amount.detail === "5d" &&
          usage.amount.title.includes(usage.expectedExact) &&
          usage.amount.title.includes(`as of ${usage.expectedAsOf}`) &&
          !usage.amount.title.includes("%") && !/\d\s+of\s+\d/.test(usage.amount.title) &&
          usage.amount.accessible === usage.amount.title &&
          usage.zero.value === "0" && usage.zero.detail === "1h" &&
          usage.zero.title.includes("0 credits used this month") &&
          !usage.zero.title.includes("as of") && !usage.zero.title.includes("Invalid Date"),
        JSON.stringify(usage),
      );
    } catch (e) {
      record(
        "monthly Codex credits show consumed amount, reset countdown and source freshness without inventing a cap",
        false,
        e.message,
      );
    }

    // G0s — the slack plugin's page markup (phase 4 increment 4.28b): index.html
    // holds only `<!-- slot:slack-<name> -->` comments, and the client's
    // activate renders plugins/slack/client/markup.js at them before it imports
    // the legacy modules. With the plugin on, once the loader settled, every
    // page root id is in the page exactly once, each slot's roots are its
    // marker's siblings in order with the last one right before the marker (the
    // chip in the top bar's right group, the pages and overlays at the shell's
    // top level), and the client is active. (G10 pins the markup absent with
    // the plugin off.)
    {
      const slackMarkupCheck = "slack plugin markup: each slot's page roots render once, in order, right before its index.html slot (plugins on)";
      try {
        const SLOTS = [
          ["slack-page-title", ["slackMessagesPageTitle"]],
          ["slack-service-nav", ["slackServiceNavigation"]],
          ["slack-chip", ["slackWidget"]],
          ["slack-pages", ["slackSearchView", "slackMessagesView"]],
          ["slack-overlays", ["slackMessagesSearchOverlay", "slackMessageWakeDialog", "slackMessageImageLightbox"]],
        ];
        const markup = await page.evaluate(async (slots) => {
          const status = await window.__plugins.ready();
          const markers = new Map();
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const match = /^slot:(slack-[a-z-]+)$/.exec(node.data.trim());
            if (match) markers.set(match[1], [...(markers.get(match[1]) || []), node]);
          }
          const previousElement = (node) => {
            let at = node.previousSibling;
            while (at && at.nodeType !== Node.ELEMENT_NODE) at = at.previousSibling;
            return at;
          };
          return {
            slack: status.plugins.find((p) => p.id === "slack")?.state ?? null,
            slots: slots.map(([slot, ids]) => {
              const marker = markers.get(slot) || [];
              const roots = ids.map((id) => document.getElementById(id));
              return {
                slot,
                markers: marker.length,
                counts: ids.map((id) => document.querySelectorAll(`#${id}`).length),
                siblings: roots.every((root) => root && root.parentNode === marker[0]?.parentNode),
                ordered: roots.every((root, i) => i === 0 || (roots[i - 1] && root
                  && (roots[i - 1].compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING))),
                last: marker.length === 1 && previousElement(marker[0]) === roots.at(-1),
                parent: marker[0]?.parentElement?.id || marker[0]?.parentElement?.className || null,
              };
            }),
          };
        }, SLOTS);
        record(slackMarkupCheck, markup.slack === "active" && markup.slots.length === SLOTS.length
          && markup.slots.every((s) => s.markers === 1 && s.counts.every((n) => n === 1) && s.siblings && s.ordered && s.last),
          JSON.stringify(markup));
      } catch (e) {
        record(slackMarkupCheck, false, e.message);
      }
    }

    // G1 — Slack's setup form carries the shared message scopes, and a healthy
    // connected-but-empty widget can still reopen the user-token path. Mock the
    // two Slack responses in-page so this remains credential-free and never
    // reaches Slack.
    try {
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const toggle = document.querySelector("#slackToggle");
        const dropdown = document.querySelector("#slackDropdown");
        const requiredScopes = [
          "emoji:read",
          "files:read",
          "files:write",
          "channels:write",
          "groups:write",
          "im:write",
          "mpim:write",
          "usergroups:read",
        ];

        toggle?.click();
        await sleep(50);
        const setupText = dropdown?.textContent || "";
        const setupHasScopes = requiredScopes.every((scope) => setupText.includes(scope));

        const originalFetch = window.fetch;
        let result;
        try {
          window.fetch = (resource, options) => {
            const rawUrl = typeof resource === "string" ? resource : resource?.url || "";
            const pathname = new URL(rawUrl, window.location.href).pathname;
            if (pathname === "/api/slack/notifications/connect") {
              return Promise.resolve(
                new Response(JSON.stringify({ ok: true }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (pathname === "/api/slack/notifications") {
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    configured: true,
                    realtime: true,
                    notifications: [],
                    // Per-channel notification levels (the level roster).
                    channels: [],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (pathname === "/api/slack/messages/directory") {
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    users: [],
                    userGroups: [],
                    customEmojis: [],
                    truncated: false,
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return originalFetch.call(window, resource, options);
          };

          const input = dropdown?.querySelector(".chip-connect-input");
          if (input) input.value = "xoxp-smoke-token";
          dropdown
            ?.querySelector(".chip-connect-form")
            ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
          await sleep(150);

          const connectedEmpty = document.querySelector("#slackWidget")?.classList.contains("is-empty");
          const emptyNotificationTargetHidden = toggle?.getClientRects().length === 0;
          if (document.querySelector("#slackServiceNavigation")?.hidden) {
            document.querySelector("#slackServiceToggle")?.click();
            await sleep(50);
          }
          const updatesToggle = document.querySelector("#slackUpdatesToggle");
          const updatesVisible = updatesToggle?.getClientRects().length > 0;
          updatesToggle?.click();
          await sleep(50);
          const updateButton = dropdown?.querySelector('[data-slack-action="update-connection"]');
          const openButton = dropdown?.querySelector('[data-slack-action="open-slack"]');
          updateButton?.click();
          await sleep(50);

          result = {
            setupHasScopes,
            connectedEmpty,
            emptyNotificationTargetHidden,
            updatesVisible,
            hadUpdateAction: Boolean(updateButton),
            hadOpenAction: Boolean(openButton),
            reconnectHeading:
              dropdown?.querySelector(".chip-dropdown-header span")?.textContent || "",
            hasUserTokenInput: Boolean(dropdown?.querySelector(".chip-connect-input")),
            hasAppTokenInput: Boolean(dropdown?.querySelector(".slack-app-token-input")),
          };
          updatesToggle?.click();
          document.querySelector("#serviceBack")?.click();
        } finally {
          window.fetch = originalFetch;
        }
        return result;
      });
      const ok =
        r.setupHasScopes &&
        r.connectedEmpty &&
        r.emptyNotificationTargetHidden &&
        r.updatesVisible &&
        r.hadUpdateAction &&
        r.hadOpenAction &&
        r.reconnectHeading === "Update Slack connection" &&
        r.hasUserTokenInput &&
        !r.hasAppTokenInput;
      record(
        "Slack connected state can reopen the scoped user-token flow without replacing xapp",
        ok,
        JSON.stringify(r),
      );
    } catch (e) {
      record(
        "Slack connected state can reopen the scoped user-token flow without replacing xapp",
        false,
        e.message,
      );
    }

    // G1b — the widget's "Open Slack" goes app-first: it POSTs {} to
    // /api/slack/open, opens the workspace URL only when that answer is not
    // ok:true, and never mounts a slack:// iframe (the old launcher). Every
    // Slack read and the open itself are answered in-page, so nothing reaches
    // the isolated server's open route, let alone the desktop.
    try {
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, timeoutMs = 3000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await sleep(20);
          }
          return Boolean(predicate());
        };
        const slackFrameSrc = (node) =>
          node?.nodeType === 1 && node.matches("iframe") &&
          /^slack:/i.test(node.getAttribute("src") || "")
            ? node.getAttribute("src")
            : null;
        // Negative self-test of the matcher on a DETACHED frame (never
        // inserted, so it never navigates): it must see a slack:// src.
        const detached = document.createElement("iframe");
        detached.setAttribute("src", "slack://open");
        const matcherSeesSlack = slackFrameSrc(detached) === "slack://open";
        const slackFrames = [];
        const observer = new MutationObserver((records) => {
          for (const entry of records) {
            for (const node of entry.addedNodes) {
              if (node.nodeType !== 1) continue;
              for (const frame of [node, ...node.querySelectorAll("iframe")]) {
                const src = slackFrameSrc(frame);
                if (src) slackFrames.push(src);
              }
            }
          }
        });
        observer.observe(document, { childList: true, subtree: true });
        const originalFetch = window.fetch;
        const originalOpen = window.open;
        const posts = [];
        const opened = [];
        let answer = { ok: true };
        const json = (payload) =>
          Promise.resolve(
            new Response(JSON.stringify(payload), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        let result;
        try {
          window.fetch = (resource, options) => {
            const rawUrl = typeof resource === "string" ? resource : resource?.url || "";
            const pathname = new URL(rawUrl, window.location.href).pathname;
            const method = String(options?.method || resource?.method || "GET").toUpperCase();
            if (method === "POST" && pathname === "/api/slack/open") {
              posts.push({
                body: typeof options?.body === "string" ? options.body : null,
                contentType: new Headers(options?.headers || {}).get("content-type"),
              });
              return json(answer);
            }
            if (pathname === "/api/slack/notifications") {
              return json({
                configured: true,
                realtime: true,
                workspaceUrl: "https://acme.slack.com/",
                notifications: [],
                channels: [],
              });
            }
            if (pathname === "/api/slack/messages/directory") {
              return json({ users: [], userGroups: [], customEmojis: [], truncated: false });
            }
            return originalFetch.call(window, resource, options);
          };
          window.open = (...args) => {
            opened.push(args.map((arg) => String(arg)));
            return null;
          };
          const widget = await import("/plugins/slack/client/legacy/widgets/slack.js");
          await widget.refreshSlackNotifications();
          const clickOpenSlack = async () => {
            if (document.querySelector("#slackServiceNavigation")?.hidden) {
              document.querySelector("#slackServiceToggle")?.click();
              await sleep(50);
            }
            document.querySelector("#slackUpdatesToggle")?.click();
            await sleep(50);
            const openButton = document.querySelector(
              '#slackDropdown [data-slack-action="open-slack"]',
            );
            openButton?.click();
            return {
              hadButton: Boolean(openButton),
              dropdownClosed: document.querySelector("#slackDropdown")?.hidden === true,
            };
          };

          answer = { ok: true };
          const appFirst = await clickOpenSlack();
          await waitFor(() => posts.length >= 1);
          await sleep(100); // a fallback would have opened by now
          const openedAfterOk = opened.length;

          answer = { ok: false, error: "Slack desktop app isn't available." };
          const fallback = await clickOpenSlack();
          await waitFor(() => opened.length >= 1);
          await sleep(50);
          document.querySelector("#serviceBack")?.click();
          result = {
            matcherSeesSlack,
            appFirst,
            fallback,
            openedAfterOk,
            posts,
            opened,
            slackFrames: slackFrames.slice(),
            liveSlackFrames: document.querySelectorAll('iframe[src^="slack:"]').length,
          };
        } finally {
          observer.disconnect();
          window.fetch = originalFetch;
          window.open = originalOpen;
        }
        return result;
      });
      const ok =
        r.matcherSeesSlack &&
        r.appFirst.hadButton &&
        r.appFirst.dropdownClosed &&
        r.openedAfterOk === 0 &&
        r.fallback.hadButton &&
        r.posts.length === 2 &&
        r.posts.every((post) => post.body === "{}" && post.contentType === "application/json") &&
        r.opened.length === 1 &&
        JSON.stringify(r.opened[0]) ===
          JSON.stringify(["https://acme.slack.com/", "_blank", "noopener,noreferrer"]) &&
        r.slackFrames.length === 0 &&
        r.liveSlackFrames === 0;
      record(
        "Slack widget Open Slack asks the server for the desktop app, falls back to the workspace URL, and mounts no slack:// iframe",
        ok,
        JSON.stringify(r),
      );
    } catch (e) {
      record(
        "Slack widget Open Slack asks the server for the desktop app, falls back to the workspace URL, and mounts no slack:// iframe",
        false,
        e.message,
      );
    }

    // G1a — Linear and Slack DND are alert suppression, not inbox suppression.
    // Keep populated widget reads in-page (and credentials blank), but let config
    // writes reach the real isolated server so this covers the persisted contract
    // the buttons actually use. A source-tagged sticky toast proves enabling DND
    // retires only that source's already-painted popup; the unrelated toast must
    // remain. Restore both config and fetch before G2 exercises normal alerting.
    // The Linear chip is the linear plugin's (3.11): its client starts the
    // poll that unhides it, so wait for plugins:ready first.
    try {
      await page.evaluate(() => window.__plugins.ready());
      await page.waitForFunction(() => document.querySelector("#linearWidget")?.hidden === false, { timeout: 5000 })
        .catch(() => {});
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, timeoutMs = 3000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await sleep(20);
          }
          return Boolean(predicate());
        };
        const originalFetch = window.fetch;
        const realFetch = originalFetch.bind(window);
        const linearDnd = document.querySelector("#linearDnd");
        const slackDnd = document.querySelector("#slackDnd");
        const slackToggle = document.querySelector("#slackToggle");
        let failNextConfigWrite = false;
        let failedWriteSeen = false;
        let heldConfigFailure = null;
        let releaseHeldConfigFailure = null;
        let linearToast = null;
        let slackToast = null;
        let unrelatedToast = null;
        let coveredSlackToast = null;
        let newerSlackToast = null;
        const remoteSlackAlertId = "slack:DDNDREMOTE";

        const postDnd = (linear, slack) =>
          realFetch("/api/notifications/config", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              dnd: {
                sources: { linear, slack },
              },
            }),
          });
        const buttonSettled = (button, pressed) =>
          button?.getAttribute("aria-pressed") === String(pressed) &&
          button?.getAttribute("aria-disabled") !== "true";
        const buttonIsHitTestable = (button) => {
          if (!button) return false;
          const style = getComputedStyle(button);
          const rect = button.getBoundingClientRect();
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.pointerEvents === "none" ||
            rect.width <= 0 ||
            rect.height <= 0
          ) return false;
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          return hit === button || button.contains(hit);
        };
        const clickButtonAtVisibleCenter = (button) => {
          if (!buttonIsHitTestable(button)) return false;
          const rect = button.getBoundingClientRect();
          const clientX = rect.left + rect.width / 2;
          const clientY = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(clientX, clientY);
          return hit?.dispatchEvent(new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            view: window,
          })) === true;
        };
        const dndControlsHitTestable = () =>
          buttonIsHitTestable(slackDnd) && buttonIsHitTestable(linearDnd);
        const globalPreviewsVisible = () =>
          ["#linearLatest", "#slackLatest", "#slackDirect"].every((selector) => {
            const node = document.querySelector(selector);
            return node?.closest(".top-bar-right") &&
              node.getBoundingClientRect().width > 0 &&
              getComputedStyle(node).display !== "none";
          });

        try {
          const baselineResponse = await postDnd(false, false);
          if (!baselineResponse.ok) throw new Error(`DND baseline ${baselineResponse.status}`);
          const baselineConfig = await baselineResponse.json();

          const linearNotifications = [
            {
              id: "LDNDSMOKE1",
              type: "issueAssignedToYou",
              label: "Assigned to you",
              actor: "Ada",
              title: "LIN-101 Keep the count",
              summary: "Linear details stay available on deliberate open.",
              url: "https://linear.app/probe/issue/LIN-101",
              createdAt: "2026-09-03T12:00:02.000Z",
            },
            {
              id: "LDNDSMOKE2",
              type: "issueNewComment",
              label: "New comment",
              actor: "Bo",
              title: "LIN-100 Older Linear notification",
              url: "https://linear.app/probe/issue/LIN-100",
              createdAt: "2026-09-03T12:00:01.000Z",
            },
          ];
          const slackNotifications = [
            {
              id: "DDNDSMOKE",
              type: "im",
              direct: true,
              label: "Direct message",
              title: "Ada sent a direct message",
              summary: "Slack details stay available on deliberate open.",
              latestTs: "1788436802.000100",
              createdAt: "2026-09-03T12:00:02.000Z",
              ref: {
                conversationId: "DDNDSMOKE",
                threadTs: null,
                ts: "1788436802.000100",
              },
            },
            {
              id: "CDNDSMOKE",
              name: "dnd-smoke",
              type: "channel",
              direct: false,
              level: "all",
              label: "Channel message",
              title: "#dnd-smoke has an update",
              latestTs: "1788436801.000100",
              createdAt: "2026-09-03T12:00:01.000Z",
              ref: {
                conversationId: "CDNDSMOKE",
                threadTs: null,
                ts: "1788436801.000100",
              },
            },
          ];

          window.fetch = async (input, init) => {
            const rawUrl = typeof input === "string" ? input : input?.url || "";
            const url = new URL(rawUrl, window.location.href);
            const method = String(init?.method || input?.method || "GET").toUpperCase();
            if (
              failNextConfigWrite &&
              method === "POST" &&
              url.pathname === "/api/notifications/config"
            ) {
              failNextConfigWrite = false;
              failedWriteSeen = true;
              const heldFailure = heldConfigFailure;
              heldConfigFailure = null;
              if (heldFailure) {
                heldFailure.started();
                await heldFailure.release;
              }
              return new Response(JSON.stringify({ error: "synthetic DND write failure" }), {
                status: 503,
                headers: { "content-type": "application/json" },
              });
            }
            if (method === "GET" && url.pathname === "/api/linear/notifications") {
              const config = await realFetch("/api/notifications/config", {
                cache: "no-store",
              }).then((response) => response.json());
              return new Response(
                JSON.stringify({
                  configured: true,
                  dnd: config.dnd?.sources?.linear === true,
                  dndEpoch: config.dnd?.epoch,
                  dndRevision: config.dnd?.revision,
                  dndSuppressedThrough: config.dnd?.suppressedThrough?.linear,
                  inboxUrl: "https://linear.app/probe/inbox",
                  notifications: linearNotifications,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (method === "GET" && url.pathname === "/api/slack/notifications") {
              const config = await realFetch("/api/notifications/config", {
                cache: "no-store",
              }).then((response) => response.json());
              return new Response(
                JSON.stringify({
                  configured: true,
                  dnd: config.dnd?.sources?.slack === true,
                  dndEpoch: config.dnd?.epoch,
                  dndRevision: config.dnd?.revision,
                  dndSuppressedThrough: config.dnd?.suppressedThrough?.slack,
                  realtime: false,
                  workspaceUrl: "https://probe.slack.com/",
                  appUrl: "slack://open",
                  directCount: 1,
                  notifications: slackNotifications,
                  channels: [],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (method === "GET" && url.pathname === "/api/slack/messages/directory") {
              return new Response(
                JSON.stringify({
                  users: [],
                  userGroups: [],
                  customEmojis: [],
                  truncated: false,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return realFetch(input, init);
          };

          const [linearWidget, slackWidget, toasts, dndPolicy] = await Promise.all([
            import("/plugins/linear/client/legacy/widgets/linear.js"),
            import("/plugins/slack/client/legacy/widgets/slack.js"),
            import("/js/notifications/toasts.js"),
            import("/js/notifications/dnd.js"),
          ]);

          // Pin both sides of the transport fence directly. The enable
          // watermark must keep rejecting old/equal alerts even after DND is
          // disabled, while the disable revision and anything newer pass.
          const policyProbeSource = `probe-dnd-${Date.now()}`;
          const policyProbeEpoch = baselineConfig.dnd?.epoch;
          dndPolicy.setNotificationSourceDnd(
            policyProbeSource,
            true,
            policyProbeEpoch,
            101,
            { epoch: policyProbeEpoch, revision: 101 },
          );
          const oldAlertSuppressed = dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            policyProbeEpoch,
            100,
          );
          const equalAlertSuppressed = dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            policyProbeEpoch,
            101,
          );
          dndPolicy.setNotificationSourceDnd(
            policyProbeSource,
            false,
            policyProbeEpoch,
            102,
            { epoch: policyProbeEpoch, revision: 101 },
          );
          const oldAfterDisableSuppressed = dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            policyProbeEpoch,
            100,
          );
          const disableRevisionAllowed = !dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            policyProbeEpoch,
            102,
          );
          const newerAlertAllowed = !dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            policyProbeEpoch,
            103,
          );
          const resetEpochAllowed = !dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            `${policyProbeEpoch}-reset`,
            0,
          );
          dndPolicy.setNotificationDndPolicyEpoch(null);
          const invalidReadyClearedState =
            dndPolicy.notificationSourceDndState(policyProbeSource).enabled === false &&
            dndPolicy.notificationSourceDndState(policyProbeSource).epoch == null;
          const invalidReadyTokenlessAllowed = !dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            null,
            100,
          );
          const invalidReadyRejectedDelayedState =
            dndPolicy.setNotificationSourceDnd(
              policyProbeSource,
              true,
              policyProbeEpoch,
              104,
              { epoch: policyProbeEpoch, revision: 104 },
            ) === false &&
            dndPolicy.notificationSourceDndState(policyProbeSource).enabled === false &&
            dndPolicy.notificationSourceDndState(policyProbeSource).epoch == null;
          const invalidReadyKeptHistoricalFence = dndPolicy.shouldSuppressNotificationAlert(
            policyProbeSource,
            policyProbeEpoch,
            100,
          );
          dndPolicy.setNotificationDndPolicyEpoch(policyProbeEpoch);
          await Promise.all([
            linearWidget.refreshLinearNotifications(),
            slackWidget.refreshSlackNotifications(),
          ]);
          const populated = await waitFor(
            () =>
              document.querySelector("#linearCount")?.textContent === "2" &&
              document.querySelector("#slackCount")?.textContent === "2" &&
              document.querySelector("#slackDirect")?.hidden === false,
          );
          const populatedDndControlsHitTestable = dndControlsHitTestable();

          // The controls must also remain reachable before any unread item
          // exists, so DND can be enabled proactively rather than only after a
          // notification has already arrived.
          const savedLinearNotifications = linearNotifications.splice(0);
          const savedSlackNotifications = slackNotifications.splice(0);
          await Promise.all([
            linearWidget.refreshLinearNotifications(),
            slackWidget.refreshSlackNotifications(),
          ]);
          const emptyDndControlsHitTestable =
            document.querySelector("#linearWidget")?.classList.contains("is-empty") === true &&
            document.querySelector("#slackWidget")?.classList.contains("is-empty") === true &&
            dndControlsHitTestable();
          const emptyCoordinateEnableStarted = clickButtonAtVisibleCenter(linearDnd);
          const emptyCoordinateEnabled = await waitFor(() => buttonSettled(linearDnd, true));
          const emptyCoordinateDisableStarted = clickButtonAtVisibleCenter(linearDnd);
          const emptyCoordinateDisabled = await waitFor(() => buttonSettled(linearDnd, false));
          const emptyCoordinateRoundTrip =
            emptyCoordinateEnableStarted &&
            emptyCoordinateEnabled &&
            emptyCoordinateDisableStarted &&
            emptyCoordinateDisabled;
          linearNotifications.push(...savedLinearNotifications);
          slackNotifications.push(...savedSlackNotifications);
          await Promise.all([
            linearWidget.refreshLinearNotifications(),
            slackWidget.refreshSlackNotifications(),
          ]);
          const globalCountsBefore =
            document.querySelector("#linearCount")?.textContent === "2" &&
            document.querySelector("#slackCount")?.textContent === "2" &&
            document.querySelector("#linearCount")?.closest(".top-bar-right") &&
            document.querySelector("#slackCount")?.closest(".top-bar-right") &&
            document.querySelector("#linearCount")?.getClientRects().length > 0 &&
            document.querySelector("#slackCount")?.getClientRects().length > 0;
          const previewsVisibleBefore = globalPreviewsVisible();
          const iconOnlyServiceEntries = ["linear", "slack"].every((service) =>
            document.querySelector(`#${service}ServiceToggle`)?.textContent.trim() === "",
          );
          const compactNotificationEntries = ["linear", "slack"].every((service) => {
            const icon = document.querySelector(`#${service}ServiceToggle svg`).getBoundingClientRect();
            const count = document.querySelector(`#${service}Count`).getBoundingClientRect();
            const scale = icon.width / 14;
            const toggle = document.querySelector(`#${service}Toggle`);
            return Math.abs((count.left - icon.right) / scale - 6) < 0.5 &&
              Math.abs((count.top + count.bottom - icon.top - icon.bottom) / scale) < 1 &&
              !toggle.querySelector("svg") && !/[▾⌄]/.test(toggle.textContent);
          });
          const linearBorder = getComputedStyle(document.querySelector("#linearWidget"));
          const slackBorder = getComputedStyle(document.querySelector("#slackWidget"));
          const coloredWidgetOutlines =
            parseFloat(linearBorder.borderTopWidth) > 0 &&
            parseFloat(slackBorder.borderTopWidth) > 0 &&
            linearBorder.borderTopColor !== "rgba(0, 0, 0, 0)" &&
            slackBorder.borderTopColor !== "rgba(0, 0, 0, 0)" &&
            linearBorder.borderTopColor !== slackBorder.borderTopColor;
          document.querySelector("#linearServiceToggle")?.click();
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const previewsAndMuteRemainInService =
            document.querySelector("#linearServiceNavigation")?.hidden === false &&
            globalPreviewsVisible() && dndControlsHitTestable();
          document.querySelector("#serviceBack")?.click();
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

          linearToast = toasts.showNotification({
            title: "Existing Linear DND toast",
            notificationId: "linear:LDNDTOAST",
            sticky: true,
          });
          slackToast = toasts.showNotification({
            title: "Existing Slack DND toast",
            notificationId: "slack:DDNDTOAST",
            sticky: true,
          });
          unrelatedToast = toasts.showNotification({
            title: "Unrelated DND toast",
            notificationId: "gmail:GDNDTOAST",
            sticky: true,
          });

          // A rejected enable must leave both the confirmed state and any
          // already-painted toast untouched. Then emulate another tab enabling
          // each source and prove the pushed policy retires those stale toasts
          // without waiting for either widget's next poll.
          failNextConfigWrite = true;
          const populatedCoordinateClickStarted = clickButtonAtVisibleCenter(linearDnd);
          const failedEnableRolledBack = await waitFor(() => buttonSettled(linearDnd, false));
          const failedEnableToastStayed =
            linearToast?.isConnected === true &&
            !linearToast.classList.contains("dismissing");
          const remoteLinearResponse = await postDnd(true, false);
          const linearEnabled = await waitFor(() => buttonSettled(linearDnd, true));
          const remoteSlackEnableResponse = await postDnd(true, true);
          const remoteSlackEnableConfig = await remoteSlackEnableResponse.json();
          const slackEnabled = await waitFor(() => buttonSettled(slackDnd, true));
          await sleep(250);
          // The retired toasts leave on toasts.js's 180 ms removal timer; under
          // load that can land after the fixed sleep (a known flake, 5.3).
          await waitFor(() => linearToast?.isConnected === false && slackToast?.isConnected === false);

          const enabledConfig = await realFetch("/api/notifications/config", {
            cache: "no-store",
          }).then((response) => response.json());
          const countOnly = {
            linearCount: document.querySelector("#linearCount")?.textContent || "",
            slackCount: document.querySelector("#slackCount")?.textContent || "",
            linearCountDisplay: getComputedStyle(document.querySelector("#linearCount")).display,
            slackCountDisplay: getComputedStyle(document.querySelector("#slackCount")).display,
            linearLatestDisplay: getComputedStyle(
              document.querySelector("#linearLatest"),
            ).display,
            slackLatestDisplay: getComputedStyle(document.querySelector("#slackLatest")).display,
            slackDirectDisplay: getComputedStyle(document.querySelector("#slackDirect")).display,
            slackDirectCount: document.querySelector("#slackDirect")?.textContent || "",
            slackDirectStillUnread: document.querySelector("#slackDirect")?.hidden === false,
            slackTitle: slackToggle?.title || "",
          };
          const sourceToastsGone =
            linearToast?.isConnected === false && slackToast?.isConnected === false;
          const unrelatedStayed =
            unrelatedToast?.isConnected === true &&
            !unrelatedToast.classList.contains("dismissing");

          const linearCards = (document.querySelector("#linearWidget")?.dataset.notifIds || "")
            .split("\n")
            .filter(Boolean);
          slackToggle?.click();
          await sleep(50);
          const slackCards = [
            ...document.querySelectorAll("#slackDropdown .chip-notif"),
          ].map((card) => card.dataset.id);
          slackToggle?.click();
          document.querySelector("#serviceBack")?.click();

          // A newer server policy learned while this disable write is pending
          // must survive the local failure. Holding the synthetic 503 lets a
          // separate real config write overtake it deterministically.
          let markHeldConfigFailureStarted;
          const heldConfigFailureStarted = new Promise((resolve) => {
            markHeldConfigFailureStarted = resolve;
          });
          const heldConfigFailureRelease = new Promise((resolve) => {
            releaseHeldConfigFailure = resolve;
          });
          heldConfigFailure = {
            started: markHeldConfigFailureStarted,
            release: heldConfigFailureRelease,
          };
          failNextConfigWrite = true;
          linearDnd?.click();
          const pendingFailureIntercepted = await Promise.race([
            heldConfigFailureStarted.then(() => true),
            sleep(3000).then(() => false),
          ]);
          const remoteLinearDisableResponse = await postDnd(false, true);
          const newerPolicyAppliedWhilePending = await waitFor(
            () =>
              linearDnd?.getAttribute("aria-pressed") === "false" &&
              linearDnd?.getAttribute("aria-disabled") === "true",
          );
          releaseHeldConfigFailure?.();
          releaseHeldConfigFailure = null;
          const failedDisableKeptNewerPolicy = await waitFor(
            () => buttonSettled(linearDnd, false),
          );

          // Complete a pushed Slack on→off interval without a widget poll. Its
          // enable watermark must survive the disable, while the first alert
          // authorized by the newer off policy must still be shown.
          const remoteSlackResponse = await postDnd(false, false);
          const remoteSlackDisableConfig = await remoteSlackResponse.json();
          const slackDisabledByPolicyPush = await waitFor(
            () => buttonSettled(slackDnd, false),
          );
          const pushedIntervalFenceRetained = dndPolicy.shouldSuppressNotificationAlert(
            "slack",
            remoteSlackEnableConfig.dnd?.epoch,
            remoteSlackEnableConfig.dnd?.revision,
          );
          const pushedDisableRevisionAllowed = !dndPolicy.shouldSuppressNotificationAlert(
            "slack",
            remoteSlackDisableConfig.dnd?.epoch,
            remoteSlackDisableConfig.dnd?.revision,
          );
          // Reapply the off snapshot as though this tab had reconnected after
          // missing the whole enabled interval. The retained watermark retires
          // a covered old toast, but must not remove one authorized by the
          // newer post-disable revision.
          coveredSlackToast = toasts.showNotification({
            title: "Covered pre-DND Slack toast",
            notificationId: "slack:DDNDCOVERED",
            sticky: true,
            notificationPolicyEpoch: remoteSlackEnableConfig.dnd?.epoch,
            notificationPolicyRevision: remoteSlackEnableConfig.dnd?.revision,
          });
          newerSlackToast = toasts.showNotification({
            title: "Newer post-DND Slack toast",
            notificationId: "slack:DDNDNEWER",
            sticky: true,
            notificationPolicyEpoch: remoteSlackDisableConfig.dnd?.epoch,
            notificationPolicyRevision: remoteSlackDisableConfig.dnd?.revision,
          });
          dndPolicy.applyNotificationDndPolicy(remoteSlackDisableConfig.dnd);
          await sleep(250);
          await waitFor(() => coveredSlackToast?.isConnected === false);
          const reconnectCoveredToastGone = coveredSlackToast?.isConnected === false;
          const reconnectNewerToastStayed =
            newerSlackToast?.isConnected === true &&
            !newerSlackToast.classList.contains("dismissing");
          const remoteSlackTs = (Date.now() / 1000).toFixed(6);
          const remoteSlackSourceResponse = await realFetch(
            "/api/notifications/_test/source-cache",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                source: "slack",
                data: {
                  configured: false,
                  notifications: [
                    {
                      id: "DDNDREMOTE",
                      type: "im",
                      direct: true,
                      label: "Direct message",
                      title: "First alert after remote DND disable",
                      summary: "This server-authorized alert must survive stale tab state.",
                      latestTs: remoteSlackTs,
                      ref: {
                        conversationId: "DDNDREMOTE",
                        threadTs: null,
                        ts: remoteSlackTs,
                      },
                    },
                  ],
                },
              }),
            },
          );
          const remoteDisableAlertArrived = await waitFor(() =>
            Boolean(
              document.querySelector(
                `[data-notification-id="${remoteSlackAlertId}"]:not(.dismissing)`,
              ),
            ),
          );
          const slackReconciledFromRemoteAlert =
            slackDnd?.getAttribute("aria-pressed") === "false";
          await realFetch("/api/notifications/ack", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              id: remoteSlackAlertId,
              command: "dismiss",
              widgetId: "slack",
            }),
          });
          await slackWidget.refreshSlackNotifications();
          const slackDisabled = await waitFor(() => buttonSettled(slackDnd, false));
          const linearDisabled = await waitFor(() => buttonSettled(linearDnd, false));
          const disabledConfig = await realFetch("/api/notifications/config", {
            cache: "no-store",
          }).then((response) => response.json());

          return {
            populated,
            populatedDndControlsHitTestable,
            emptyDndControlsHitTestable,
            emptyCoordinateRoundTrip,
            populatedCoordinateClickStarted,
            globalCountsBefore,
            previewsVisibleBefore,
            iconOnlyServiceEntries,
            compactNotificationEntries,
            coloredWidgetOutlines,
            previewsAndMuteRemainInService,
            linearEnabled,
            slackEnabled,
            enabledConfig: enabledConfig.dnd,
            countOnly,
            sourceToastsGone,
            unrelatedStayed,
            linearCards,
            slackCards,
            remoteLinearWriteOk: remoteLinearResponse.ok,
            remoteSlackEnableWriteOk: remoteSlackEnableResponse.ok,
            pendingFailureIntercepted,
            remoteLinearDisableWriteOk: remoteLinearDisableResponse.ok,
            newerPolicyAppliedWhilePending,
            failedDisableKeptNewerPolicy,
            remoteSlackWriteOk: remoteSlackResponse.ok,
            slackDisabledByPolicyPush,
            pushedIntervalFenceRetained,
            pushedDisableRevisionAllowed,
            reconnectCoveredToastGone,
            reconnectNewerToastStayed,
            remoteSlackSourceOk: remoteSlackSourceResponse.ok,
            remoteDisableAlertArrived,
            slackReconciledFromRemoteAlert,
            oldAlertSuppressed,
            equalAlertSuppressed,
            oldAfterDisableSuppressed,
            disableRevisionAllowed,
            newerAlertAllowed,
            resetEpochAllowed,
            invalidReadyClearedState,
            invalidReadyTokenlessAllowed,
            invalidReadyRejectedDelayedState,
            invalidReadyKeptHistoricalFence,
            failedWriteSeen,
            failedEnableRolledBack,
            failedEnableToastStayed,
            linearDisabled,
            slackDisabled,
            disabledConfig: disabledConfig.dnd,
          };
        } finally {
          failNextConfigWrite = false;
          releaseHeldConfigFailure?.();
          releaseHeldConfigFailure = null;
          // Restore local button state through the same handlers when a partial
          // assertion failed, then force the isolated server config clean so G2
          // always starts from normal alerting semantics.
          if (
            linearDnd?.getAttribute("aria-pressed") === "true" &&
            linearDnd?.getAttribute("aria-disabled") !== "true"
          ) {
            linearDnd.click();
            await waitFor(() => buttonSettled(linearDnd, false), 1000);
          }
          if (
            slackDnd?.getAttribute("aria-pressed") === "true" &&
            slackDnd?.getAttribute("aria-disabled") !== "true"
          ) {
            slackDnd.click();
            await waitFor(() => buttonSettled(slackDnd, false), 1000);
          }
          await realFetch("/api/notifications/ack", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              id: remoteSlackAlertId,
              command: "dismiss",
              widgetId: "slack",
            }),
          }).catch(() => {});
          await postDnd(false, false).catch(() => {});
          window.fetch = originalFetch;
          linearToast?.remove();
          slackToast?.remove();
          unrelatedToast?.remove();
          coveredSlackToast?.remove();
          newerSlackToast?.remove();
          document.querySelector("#serviceBack")?.click();
        }
      });
      const ok =
        r.populated &&
        r.populatedDndControlsHitTestable &&
        r.emptyDndControlsHitTestable &&
        r.emptyCoordinateRoundTrip &&
        r.populatedCoordinateClickStarted &&
        r.globalCountsBefore &&
        r.previewsVisibleBefore &&
        r.iconOnlyServiceEntries &&
        r.compactNotificationEntries &&
        r.coloredWidgetOutlines &&
        r.previewsAndMuteRemainInService &&
        r.linearEnabled &&
        r.slackEnabled &&
        r.enabledConfig?.sources?.linear === true &&
        r.enabledConfig?.sources?.slack === true &&
        r.countOnly.linearCount === "2" &&
        r.countOnly.slackCount === "2" &&
        r.countOnly.linearCountDisplay !== "none" &&
        r.countOnly.slackCountDisplay !== "none" &&
        r.countOnly.linearLatestDisplay === "none" &&
        r.countOnly.slackLatestDisplay === "none" &&
        r.countOnly.slackDirectDisplay !== "none" &&
        r.countOnly.slackDirectCount === "@ 1" &&
        r.countOnly.slackDirectStillUnread &&
        r.countOnly.slackTitle.includes("1 direct") &&
        r.countOnly.slackTitle.includes("Do Not Disturb") &&
        r.sourceToastsGone &&
        r.unrelatedStayed &&
        JSON.stringify(r.linearCards) === JSON.stringify(["LDNDSMOKE1", "LDNDSMOKE2"]) &&
        JSON.stringify(r.slackCards) === JSON.stringify(["DDNDSMOKE", "CDNDSMOKE"]) &&
        r.remoteLinearWriteOk &&
        r.remoteSlackEnableWriteOk &&
        r.pendingFailureIntercepted &&
        r.remoteLinearDisableWriteOk &&
        r.newerPolicyAppliedWhilePending &&
        r.failedDisableKeptNewerPolicy &&
        r.remoteSlackWriteOk &&
        r.slackDisabledByPolicyPush &&
        r.pushedIntervalFenceRetained &&
        r.pushedDisableRevisionAllowed &&
        r.reconnectCoveredToastGone &&
        r.reconnectNewerToastStayed &&
        r.remoteSlackSourceOk &&
        r.remoteDisableAlertArrived &&
        r.slackReconciledFromRemoteAlert &&
        r.oldAlertSuppressed &&
        r.equalAlertSuppressed &&
        r.oldAfterDisableSuppressed &&
        r.disableRevisionAllowed &&
        r.newerAlertAllowed &&
        r.resetEpochAllowed &&
        r.invalidReadyClearedState &&
        r.invalidReadyTokenlessAllowed &&
        r.invalidReadyRejectedDelayedState &&
        r.invalidReadyKeptHistoricalFence &&
        r.failedWriteSeen &&
        r.failedEnableRolledBack &&
        r.failedEnableToastStayed &&
        r.linearDisabled &&
        r.slackDisabled &&
        r.disabledConfig?.sources?.linear === false &&
        r.disabledConfig?.sources?.slack === false;
      record(
        "Linear and Slack DND keep only counts proactive while deliberate cards and unrelated toasts survive",
        ok,
        JSON.stringify(r),
      );
    } catch (e) {
      record(
        "Linear and Slack DND keep only counts proactive while deliberate cards and unrelated toasts survive",
        false,
        e.message,
      );
    }

    // G1b — Gmail and Calendar use the same server-confirmed DND policy. Gmail
    // retains its unread count; Calendar replaces today's inline event titles
    // with the number of remaining timed events. Calendar's legacy reminder
    // loop must also stay silent and must not replay a reminder when DND ends.
    try {
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, timeoutMs = 3000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await sleep(20);
          }
          return Boolean(predicate());
        };
        const originalFetch = window.fetch;
        const realFetch = originalFetch.bind(window);
        const gmailDnd = document.querySelector("#gmailDnd");
        const gcalDnd = document.querySelector("#gcalDnd");
        const gmailToggle = document.querySelector("#gmailToggle");
        const gcalToggle = document.querySelector("#gcalToggle");
        let gmailToast = null;
        let gcalToast = null;
        let unrelatedToast = null;
        let freshCalendarToast = null;
        let failNextConfigWrite = false;
        let failedConfigWrites = 0;
        let heldConfigFailure = null;
        let releaseHeldConfigFailure = null;

        const postDnd = (gmail, gcal) =>
          realFetch("/api/notifications/config", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ dnd: { sources: { gmail, gcal } } }),
          });
        const buttonSettled = (button, pressed) =>
          button?.getAttribute("aria-pressed") === String(pressed) &&
          button?.getAttribute("aria-disabled") !== "true";
        const buttonIsHitTestable = (button) => {
          if (!button) return false;
          const style = getComputedStyle(button);
          const rect = button.getBoundingClientRect();
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.pointerEvents === "none" ||
            rect.width <= 0 ||
            rect.height <= 0
          ) return false;
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          return hit === button || button.contains(hit);
        };
        const clickButtonAtVisibleCenter = (button) => {
          if (!buttonIsHitTestable(button)) return false;
          const rect = button.getBoundingClientRect();
          const clientX = rect.left + rect.width / 2;
          const clientY = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(clientX, clientY);
          return hit?.dispatchEvent(new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            view: window,
          })) === true;
        };
        const coordinateRoundTrip = async (button) => {
          const enableStarted = clickButtonAtVisibleCenter(button);
          const enabled = await waitFor(() => buttonSettled(button, true));
          const disableStarted = clickButtonAtVisibleCenter(button);
          const disabled = await waitFor(() => buttonSettled(button, false));
          return enableStarted && enabled && disableStarted && disabled;
        };

        const gmailNotifications = [
          {
            id: "GDNDSMOKE1",
            label: "Email",
            actor: "Ada",
            title: "Keep the Gmail count",
            summary: "Email details stay available on deliberate open.",
            createdAt: Date.now() - 1000,
            url: "https://mail.google.com/mail/u/0/#inbox/GDNDSMOKE1",
          },
          {
            id: "GDNDSMOKE2",
            label: "Email",
            actor: "Bo",
            title: "Older unread email",
            createdAt: Date.now() - 2000,
            url: "https://mail.google.com/mail/u/0/#inbox/GDNDSMOKE2",
          },
        ];
        const now = Date.now();
        const gcalEvents = [
          {
            id: "GCALDNDSMOKE1",
            title: "Private calendar title",
            calendar: "Probe calendar",
            start: new Date(now + 60_000).toISOString(),
            end: new Date(now + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [],
            url: "https://calendar.google.com/calendar/event?eid=GCALDNDSMOKE1",
          },
          {
            id: "GCALDNDSMOKE2",
            title: "Later private calendar title",
            calendar: "Probe calendar",
            start: new Date(now + 7_200_000).toISOString(),
            end: new Date(now + 10_800_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [],
            url: "https://calendar.google.com/calendar/event?eid=GCALDNDSMOKE2",
          },
        ];

        try {
          const baselineResponse = await postDnd(false, false);
          if (!baselineResponse.ok) throw new Error(`DND baseline ${baselineResponse.status}`);

          window.fetch = async (input, init) => {
            const rawUrl = typeof input === "string" ? input : input?.url || "";
            const url = new URL(rawUrl, window.location.href);
            const method = String(init?.method || input?.method || "GET").toUpperCase();
            if (
              failNextConfigWrite &&
              method === "POST" &&
              url.pathname === "/api/notifications/config"
            ) {
              failNextConfigWrite = false;
              failedConfigWrites += 1;
              const heldFailure = heldConfigFailure;
              heldConfigFailure = null;
              if (heldFailure) {
                heldFailure.started();
                await heldFailure.release;
              }
              return new Response(JSON.stringify({ error: "synthetic DND write failure" }), {
                status: 503,
                headers: { "content-type": "application/json" },
              });
            }
            if (method === "GET" && url.pathname === "/api/gmail/notifications") {
              const config = await realFetch("/api/notifications/config", {
                cache: "no-store",
              }).then((response) => response.json());
              return new Response(
                JSON.stringify({
                  configured: true,
                  dnd: config.dnd?.sources?.gmail === true,
                  dndEpoch: config.dnd?.epoch,
                  dndRevision: config.dnd?.revision,
                  dndSuppressedThrough: config.dnd?.suppressedThrough?.gmail,
                  inboxUrl: "https://mail.google.com/mail/u/0/#inbox",
                  notifications: gmailNotifications,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (method === "GET" && url.pathname === "/api/gcal/events") {
              const config = await realFetch("/api/notifications/config", {
                cache: "no-store",
              }).then((response) => response.json());
              const today = new Date();
              const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(
                2,
                "0",
              )}-${String(today.getDate()).padStart(2, "0")}`;
              return new Response(
                JSON.stringify({
                  configured: true,
                  dnd: config.dnd?.sources?.gcal === true,
                  dndEpoch: config.dnd?.epoch,
                  dndRevision: config.dnd?.revision,
                  dndSuppressedThrough: config.dnd?.suppressedThrough?.gcal,
                  date,
                  today: date,
                  calendarUrl: "https://calendar.google.com/calendar/u/0/r/day",
                  events: gcalEvents,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return realFetch(input, init);
          };

          const [gmailWidget, gcalWidget, toasts] = await Promise.all([
            import("/plugins/google/client/legacy/widgets/gmail.js"),
            import("/plugins/google/client/legacy/widgets/gcal.js"),
            import("/js/notifications/toasts.js"),
          ]);
          await Promise.all([
            gmailWidget.refreshGmailNotifications(),
            gcalWidget.refreshGcalNotifications(),
          ]);
          const populated = await waitFor(
            () =>
              document.querySelector("#gmailCount")?.textContent === "2" &&
              document.querySelector("#gcalCount")?.textContent === "2",
          );
          const populatedControlsHitTestable =
            buttonIsHitTestable(gmailDnd) && buttonIsHitTestable(gcalDnd);
          const populatedState = ["gmail", "gcal"].map((source) => ({
            source,
            count: document.querySelector(`#${source}Count`)?.textContent,
            widget: document.querySelector(`#${source}Widget`)?.className,
            muteReachable: buttonIsHitTestable(document.querySelector(`#${source}Dnd`)),
          }));

          const savedGmail = gmailNotifications.splice(0);
          const savedGcal = gcalEvents.splice(0);
          await Promise.all([
            gmailWidget.refreshGmailNotifications(),
            gcalWidget.refreshGcalNotifications(),
          ]);
          const emptyControlsHitTestable =
            document.querySelector("#gmailWidget")?.classList.contains("is-empty") === true &&
            document.querySelector("#gcalWidget")?.classList.contains("is-empty") === true &&
            buttonIsHitTestable(gmailDnd) &&
            buttonIsHitTestable(gcalDnd);
          const gmailCoordinateRoundTrip = await coordinateRoundTrip(gmailDnd);
          const gcalCoordinateRoundTrip = await coordinateRoundTrip(gcalDnd);
          failNextConfigWrite = true;
          const failedGmailClickStarted = clickButtonAtVisibleCenter(gmailDnd);
          const failedGmailEnableRolledBack = await waitFor(() => buttonSettled(gmailDnd, false));
          failNextConfigWrite = true;
          const failedGcalClickStarted = clickButtonAtVisibleCenter(gcalDnd);
          const failedGcalEnableRolledBack = await waitFor(() => buttonSettled(gcalDnd, false));
          gmailNotifications.push(...savedGmail);
          gcalEvents.push(...savedGcal);
          await Promise.all([
            gmailWidget.refreshGmailNotifications(),
            gcalWidget.refreshGcalNotifications(),
          ]);
          const previewsVisibleBefore =
            getComputedStyle(document.querySelector("#gmailLatest")).display !== "none" &&
            getComputedStyle(document.querySelector("#gcalNext")).display !== "none" &&
            getComputedStyle(document.querySelector("#gcalCount")).display === "none";

          gmailToast = toasts.showNotification({
            title: "Existing Gmail DND toast",
            notificationId: "gmail:GDNDTOAST",
            sticky: true,
          });
          gcalToast = toasts.showNotification({
            title: "Existing Calendar DND toast",
            notificationId: "gcal:GCALDNDTOAST",
            sticky: true,
          });
          unrelatedToast = toasts.showNotification({
            title: "Unrelated DND toast",
            notificationId: "linear:UNRELATEDDND",
            sticky: true,
          });

          const enableResponse = await postDnd(true, true);
          const enabled = await waitFor(
            () => buttonSettled(gmailDnd, true) && buttonSettled(gcalDnd, true),
          );
          await sleep(250);
          // As in the Linear/Slack block: the 180 ms toast removal can trail the sleep under load.
          await waitFor(() => gmailToast?.isConnected === false && gcalToast?.isConnected === false);
          const enabledConfig = await enableResponse.json();
          const countOnly = {
            gmailCount: document.querySelector("#gmailCount")?.textContent || "",
            gcalCount: document.querySelector("#gcalCount")?.textContent || "",
            gmailCountDisplay: getComputedStyle(document.querySelector("#gmailCount")).display,
            gcalCountDisplay: getComputedStyle(document.querySelector("#gcalCount")).display,
            gmailLatestDisplay: getComputedStyle(
              document.querySelector("#gmailLatest"),
            ).display,
            gcalNextDisplay: getComputedStyle(document.querySelector("#gcalNext")).display,
            gmailAria: gmailToggle?.getAttribute("aria-label") || "",
            gcalAria: gcalToggle?.getAttribute("aria-label") || "",
          };
          const sourceToastsGone =
            gmailToast?.isConnected === false && gcalToast?.isConnected === false;
          const unrelatedStayed =
            unrelatedToast?.isConnected === true &&
            !unrelatedToast.classList.contains("dismissing");

          gmailToggle?.click();
          await sleep(50);
          const gmailCards = [
            ...document.querySelectorAll("#gmailDropdown .chip-notif"),
          ].map((card) => card.dataset.id);
          gmailToggle?.click();
          gcalToggle?.click();
          const gcalCardsReady = await waitFor(
            () => document.querySelectorAll("#gcalDropdown [data-ev]").length === 2,
          );
          const gcalCards = [
            ...document.querySelectorAll("#gcalDropdown [data-ev]"),
          ].map((card) => card.dataset.ev);
          gcalToggle?.click();

          // Make the first event's reminder due only after DND is confirmed.
          gcalEvents[0].reminders = [5];
          await gcalWidget.refreshGcalNotifications();
          await sleep(50);
          const reminderSilentDuringDnd =
            !document.querySelector('[data-notification-id="gcal:GCALDNDSMOKE1"]') &&
            !document.querySelector("#gcalWidget")?.classList.contains("has-reminder");
          const suppressedReminderStart = gcalEvents[0].start;
          const suppressedReminderEnd = gcalEvents[0].end;
          const suppressedReminderOccurrenceKey = JSON.stringify([
            gcalEvents[0].id,
            suppressedReminderStart,
            new Date(suppressedReminderStart).getTime() - 5 * 60_000,
          ]);
          const persistedReminderSuppression = Number(
            localStorage.getItem(
              `report-viewer-gcal-reminder-dnd-v1:${suppressedReminderOccurrenceKey}`,
            ),
          ) > 0;

          let markHeldConfigFailureStarted;
          const heldConfigFailureStarted = new Promise((resolve) => {
            markHeldConfigFailureStarted = resolve;
          });
          const heldConfigFailureRelease = new Promise((resolve) => {
            releaseHeldConfigFailure = resolve;
          });
          heldConfigFailure = {
            started: markHeldConfigFailureStarted,
            release: heldConfigFailureRelease,
          };
          failNextConfigWrite = true;
          gcalDnd?.click();
          const pendingFailureIntercepted = await Promise.race([
            heldConfigFailureStarted.then(() => true),
            sleep(3000).then(() => false),
          ]);
          const disableResponse = await postDnd(false, false);
          const newerPolicyAppliedWhilePending = await waitFor(
            () =>
              gcalDnd?.getAttribute("aria-pressed") === "false" &&
              gcalDnd?.getAttribute("aria-disabled") === "true",
          );
          releaseHeldConfigFailure?.();
          releaseHeldConfigFailure = null;
          const disabled = await waitFor(
            () => buttonSettled(gmailDnd, false) && buttonSettled(gcalDnd, false),
          );
          await gcalWidget.refreshGcalNotifications();
          await sleep(50);
          const suppressedReminderDidNotReplay =
            !document.querySelector('[data-notification-id="gcal:GCALDNDSMOKE1"]') &&
            !document.querySelector("#gcalWidget")?.classList.contains("has-reminder");

          gcalEvents.push({
            id: "GCALDNDNEW",
            title: "New reminder after DND",
            calendar: "Probe calendar",
            start: new Date(Date.now() + 90_000).toISOString(),
            end: new Date(Date.now() + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [5],
            url: "https://calendar.google.com/calendar/event?eid=GCALDNDNEW",
          });
          await gcalWidget.refreshGcalNotifications();
          const freshReminderAlerted = await waitFor(() => {
            freshCalendarToast = document.querySelector(
              '[data-notification-id="gcal:GCALDNDNEW"]:not(.dismissing)',
            );
            return Boolean(freshCalendarToast) &&
              document.querySelector("#gcalWidget")?.classList.contains("has-reminder");
          });
          const disabledConfig = await disableResponse.json();

          return {
            populated,
            populatedControlsHitTestable,
            populatedState,
            emptyControlsHitTestable,
            gmailCoordinateRoundTrip,
            gcalCoordinateRoundTrip,
            failedGmailClickStarted,
            failedGmailEnableRolledBack,
            failedGcalClickStarted,
            failedGcalEnableRolledBack,
            previewsVisibleBefore,
            enabled,
            enabledConfig: enabledConfig.dnd,
            countOnly,
            sourceToastsGone,
            unrelatedStayed,
            gmailCards,
            gcalCardsReady,
            gcalCards,
            reminderSilentDuringDnd,
            persistedReminderSuppression,
            suppressedReminderStart,
            suppressedReminderEnd,
            suppressedReminderOccurrenceKey,
            pendingFailureIntercepted,
            newerPolicyAppliedWhilePending,
            failedConfigWrites,
            disabled,
            disabledConfig: disabledConfig.dnd,
            suppressedReminderDidNotReplay,
            freshReminderAlerted,
          };
        } finally {
          failNextConfigWrite = false;
          releaseHeldConfigFailure?.();
          releaseHeldConfigFailure = null;
          await postDnd(false, false).catch(() => {});
          window.fetch = originalFetch;
          gmailToast?.remove();
          gcalToast?.remove();
          unrelatedToast?.remove();
          freshCalendarToast?.remove();
          const [gmailWidget, gcalWidget] = await Promise.all([
            import("/plugins/google/client/legacy/widgets/gmail.js"),
            import("/plugins/google/client/legacy/widgets/gcal.js"),
          ]);
          await Promise.all([
            gmailWidget.refreshGmailNotifications(),
            gcalWidget.refreshGcalNotifications(),
          ]).catch(() => {});
        }
      });
      let reloadPage = null;
      let reloadResult = null;
      try {
        reloadPage = await browser.newPage();
        reloadPage.on("console", (msg) => {
          const text = msg.text();
          if (VERBOSE) process.stdout.write(`    [reload.console.${msg.type()}] ${text}\n`);
          if (msg.type() === "error" && !isAllowed(text)) consoleErrors.push(text);
        });
        reloadPage.on("pageerror", (err) =>
          consoleErrors.push(`reload pageerror: ${err.message}`),
        );
        reloadPage.on("response", (response) => {
          const responseUrl = response.url();
          const status = response.status();
          if (responseUrl.startsWith(url) && status >= 400 && !/favicon\.ico/i.test(responseUrl)) {
            badResponses.push(`${status} ${responseUrl.slice(url.length) || "/"}`);
          }
        });
        await reloadPage.evaluateOnNewDocument((fixtures) => {
          const nativeNotifications = [];
          const NativeWebSocket = window.WebSocket;
          function TrackedWebSocket(socketUrl, protocols) {
            const socket = protocols === undefined
              ? new NativeWebSocket(socketUrl)
              : new NativeWebSocket(socketUrl, protocols);
            if (new URL(String(socketUrl), window.location.href).pathname ===
              "/api/notifications/socket") {
              window.__gcalDndReloadNotificationSocket = socket;
            }
            return socket;
          }
          Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket);
          TrackedWebSocket.prototype = NativeWebSocket.prototype;
          Object.defineProperty(window, "WebSocket", {
            configurable: true,
            value: TrackedWebSocket,
          });
          window.__gcalDndReloadEvents = [fixtures.persisted, fixtures.missed];
          function SmokeNotification(title, options = {}) {
            nativeNotifications.push({ title, ...options });
          }
          SmokeNotification.permission = "granted";
          SmokeNotification.requestPermission = () => Promise.resolve("granted");
          SmokeNotification.prototype.close = () => {};
          Object.defineProperty(window, "Notification", {
            configurable: true,
            value: SmokeNotification,
          });
          Object.defineProperty(window, "__gcalDndReloadNative", {
            configurable: true,
            value: nativeNotifications,
          });
          Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: () => false,
          });
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const rawUrl = typeof input === "string" ? input : input?.url || "";
            const requestUrl = new URL(rawUrl, window.location.href);
            if (requestUrl.pathname === "/api/usage") {
              return new Response(JSON.stringify({ codex: {}, claude: {} }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (requestUrl.pathname === "/api/gcal/events") {
              const config = await originalFetch("/api/notifications/config", {
                cache: "no-store",
              }).then((response) => response.json());
              const today = new Date();
              const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(
                2,
                "0",
              )}-${String(today.getDate()).padStart(2, "0")}`;
              return new Response(
                JSON.stringify({
                  configured: true,
                  dnd: config.dnd?.sources?.gcal === true,
                  dndEpoch: config.dnd?.epoch,
                  dndRevision: config.dnd?.revision,
                  dndSuppressedThrough: config.dnd?.suppressedThrough?.gcal,
                  date,
                  today: date,
                  calendarUrl: "https://calendar.google.com/calendar/u/0/r/day",
                  events: window.__gcalDndReloadEvents,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return originalFetch(input, init);
          };
        }, {
          persisted: {
            id: "GCALDNDSMOKE1",
            title: "Suppressed reminder after reload",
            calendar: "Probe calendar",
            start: r.suppressedReminderStart,
            end: r.suppressedReminderEnd,
            allDay: false,
            myStatus: "accepted",
            reminders: [5],
            dndSuppressed: false,
            url: "https://calendar.google.com/calendar/event?eid=GCALDNDSMOKE1",
          },
          missed: {
            id: "GCALDNDMISSED",
            title: "Reminder from a fully missed DND interval",
            calendar: "Probe calendar",
            start: new Date(Date.now() + 90_000).toISOString(),
            end: new Date(Date.now() + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [5],
            dndSuppressed: true,
            url: "https://calendar.google.com/calendar/event?eid=GCALDNDMISSED",
          },
        });
        await reloadPage.goto(`${url}/?gcal-dnd-reload=1`, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
        await reloadPage.waitForFunction(
          () => document.querySelector("#gcalCount")?.textContent === "2",
          { timeout: 5000 },
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
        reloadResult = await reloadPage.evaluate(() => ({
          persisted: Number(
            localStorage.getItem(
              `report-viewer-gcal-reminder-dnd-v1:${JSON.stringify([
                window.__gcalDndReloadEvents[0].id,
                window.__gcalDndReloadEvents[0].start,
                new Date(window.__gcalDndReloadEvents[0].start).getTime() - 5 * 60_000,
              ])}`,
            ),
          ) > 0,
          toast: Boolean(
            document.querySelector('[data-notification-id="gcal:GCALDNDSMOKE1"]'),
          ),
          missedToast: Boolean(
            document.querySelector('[data-notification-id="gcal:GCALDNDMISSED"]'),
          ),
          missedPersisted: (() => {
            const event = window.__gcalDndReloadEvents[1];
            const occurrenceKey = JSON.stringify([
              event.id,
              event.start,
              new Date(event.start).getTime() - 5 * 60_000,
            ]);
            return Number(
              localStorage.getItem(
                `report-viewer-gcal-reminder-dnd-v1:${occurrenceKey}`,
              ),
            ) > 0;
          })(),
          glow: document.querySelector("#gcalWidget")?.classList.contains("has-reminder"),
          nativeCount: (window.__gcalDndReloadNative || []).filter(
            (notification) =>
              notification.tag === "gcal:GCALDNDSMOKE1" ||
              notification.tag === "gcal:GCALDNDMISSED",
          ).length,
          dnd: document.querySelector("#gcalDnd")?.getAttribute("aria-pressed"),
        }));
        const epochRace = await reloadPage.evaluate(async () => {
          const [dndPolicy, gcalWidget] = await Promise.all([
            import("/js/notifications/dnd.js"),
            import("/plugins/google/client/legacy/widgets/gcal.js"),
          ]);
          const beforeEpoch = `gcal-before-${Date.now()}`;
          const afterEpoch = `gcal-after-${Date.now()}`;
          dndPolicy.applyNotificationDndPolicy({
            epoch: beforeEpoch,
            revision: 1,
            sources: { gcal: true },
            suppressedThrough: { gcal: { epoch: beforeEpoch, revision: 1 } },
          });
          dndPolicy.setNotificationDndPolicyEpoch(afterEpoch);
          const now = Date.now();
          window.__gcalDndReloadEvents.splice(0, window.__gcalDndReloadEvents.length, {
            id: "GCALDNDEPOCH",
            title: "Reminder during policy epoch handoff",
            calendar: "Probe calendar",
            start: new Date(now + 60_000).toISOString(),
            end: new Date(now + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [5],
            dndSuppressed: false,
            url: "https://calendar.google.com/calendar/event?eid=GCALDNDEPOCH",
          });
          await gcalWidget.refreshGcalNotifications();
          await new Promise((resolve) => setTimeout(resolve, 50));
          const duringHandoff = {
            toast: Boolean(
              document.querySelector('[data-notification-id="gcal:GCALDNDEPOCH"]'),
            ),
            nativeCount: (window.__gcalDndReloadNative || []).filter(
              (notification) => notification.tag === "gcal:GCALDNDEPOCH",
            ).length,
            glow: document.querySelector("#gcalWidget")?.classList.contains("has-reminder"),
          };
          dndPolicy.applyNotificationDndPolicy({
            epoch: afterEpoch,
            revision: 1,
            sources: { gcal: true },
            suppressedThrough: { gcal: { epoch: afterEpoch, revision: 1 } },
          });
          const serverConfig = await fetch("/api/notifications/config", {
            cache: "no-store",
          }).then((response) => response.json());
          dndPolicy.applyNotificationDndPolicy(serverConfig.dnd);
          return duringHandoff;
        });
        reloadResult.epochRace = epochRace;
        const newerOccurrence = await reloadPage.evaluate(async () => {
          const nextStart = new Date(Date.now() + 100).toISOString();
          const current = window.__gcalDndReloadEvents[0];
          window.__gcalDndReloadEvents.splice(0, window.__gcalDndReloadEvents.length, {
            ...current,
            id: "GCALDNDSMOKE1",
            title: "Rescheduled reminder after DND",
            start: nextStart,
            end: new Date(Date.now() + 3_600_000).toISOString(),
            reminders: [0],
            dndSuppressed: false,
          });
          await new Promise((resolve) => setTimeout(resolve, 150));
          const { refreshGcalNotifications } = await import("/plugins/google/client/legacy/widgets/gcal.js");
          await refreshGcalNotifications();
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const toast = document.querySelector(
              '[data-notification-id="gcal:GCALDNDSMOKE1"]:not(.dismissing)',
            );
            const nativeCount = (window.__gcalDndReloadNative || []).filter(
              (notification) => notification.tag === "gcal:GCALDNDSMOKE1",
            ).length;
            if (
              toast &&
              nativeCount === 1 &&
              document.querySelector("#gcalWidget")?.classList.contains("has-reminder")
            ) {
              return { toast: true, nativeCount, glow: true };
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          return {
            toast: Boolean(
              document.querySelector(
                '[data-notification-id="gcal:GCALDNDSMOKE1"]:not(.dismissing)',
              ),
            ),
            nativeCount: (window.__gcalDndReloadNative || []).filter(
              (notification) => notification.tag === "gcal:GCALDNDSMOKE1",
            ).length,
            glow: document.querySelector("#gcalWidget")?.classList.contains("has-reminder"),
          };
        });
        reloadResult.newerOccurrence = newerOccurrence;
        const acknowledgedReschedule = await reloadPage.evaluate(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const waitFor = async (predicate, timeoutMs = 3000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              if (predicate()) return true;
              await sleep(20);
            }
            return Boolean(predicate());
          };
          const { refreshGcalNotifications } = await import("/plugins/google/client/legacy/widgets/gcal.js");
          const eventId = "GCALACKRESCHEDULE";
          const firstStart = new Date(Date.now() - 1000).toISOString();
          const first = {
            id: eventId,
            title: "Calendar occurrence to acknowledge",
            calendar: "Probe calendar",
            start: firstStart,
            end: new Date(Date.now() + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [0],
            dndSuppressed: false,
            url: `https://calendar.google.com/calendar/event?eid=${eventId}`,
          };
          window.__gcalDndReloadEvents.splice(0, window.__gcalDndReloadEvents.length, first);
          const nativeBefore = (window.__gcalDndReloadNative || []).filter(
            (notification) => notification.tag === `gcal:${eventId}`,
          ).length;
          await refreshGcalNotifications();
          const firstAlerted = await waitFor(
            () =>
              Boolean(document.querySelector(`[data-notification-id="gcal:${eventId}"]`)) &&
              (window.__gcalDndReloadNative || []).filter(
                (notification) => notification.tag === `gcal:${eventId}`,
              ).length === nativeBefore + 1 &&
              document.querySelector("#gcalWidget")?.classList.contains("has-reminder"),
          );
          document.querySelector("#gcalToggle")?.click();
          const firstOccurrenceKey = JSON.stringify([eventId, firstStart, Date.parse(firstStart)]);
          const acknowledged = await waitFor(() => {
            const records = JSON.parse(
              localStorage.getItem("report-viewer-gcal-reminders-v1") || "{}",
            );
            return Number(records[firstOccurrenceKey]) > 0 && records[eventId] == null;
          });
          document.querySelector(`[data-notification-id="gcal:${eventId}"]`)?.remove();
          if (document.querySelector("#gcalToggle")?.getAttribute("aria-expanded") === "true") {
            document.querySelector("#gcalToggle")?.click();
          }

          const secondStart = new Date(Date.now() - 100).toISOString();
          window.__gcalDndReloadEvents.splice(0, window.__gcalDndReloadEvents.length, {
            ...first,
            title: "Rescheduled acknowledged Calendar occurrence",
            start: secondStart,
            end: new Date(Date.now() + 3_600_000).toISOString(),
          });
          await refreshGcalNotifications();
          const secondAlerted = await waitFor(
            () =>
              Boolean(document.querySelector(`[data-notification-id="gcal:${eventId}"]`)) &&
              (window.__gcalDndReloadNative || []).filter(
                (notification) => notification.tag === `gcal:${eventId}`,
              ).length === nativeBefore + 2 &&
              document.querySelector("#gcalWidget")?.classList.contains("has-reminder"),
          );
          return { firstAlerted, acknowledged, secondAlerted };
        });
        reloadResult.acknowledgedReschedule = acknowledgedReschedule;

        const missedLiveInterval = await reloadPage.evaluate(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const waitFor = async (predicate, timeoutMs = 3000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              if (predicate()) return true;
              await sleep(20);
            }
            return Boolean(predicate());
          };
          const gcalWidget = await import("/plugins/google/client/legacy/widgets/gcal.js");
          const eventId = "GCALDNDMISSEDLIVE";
          const eventStart = new Date(Date.now() + 1000).toISOString();
          const event = {
            id: eventId,
            title: "Preloaded reminder across a missed DND interval",
            calendar: "Probe calendar",
            start: eventStart,
            end: new Date(Date.now() + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [0],
            dndSuppressed: false,
            url: `https://calendar.google.com/calendar/event?eid=${eventId}`,
          };
          window.__gcalDndReloadEvents.splice(0, window.__gcalDndReloadEvents.length, event);
          await gcalWidget.refreshGcalNotifications();
          const preloaded =
            document.querySelector("#gcalCount")?.textContent === "1" &&
            !document.querySelector(`[data-notification-id="gcal:${eventId}"]`) &&
            window.__gcalDndReloadNotificationSocket?.readyState === WebSocket.OPEN;

          const trackedWebSocket = window.WebSocket;
          let blockedReconnectAttempts = 0;
          function BlockedNotificationWebSocket(socketUrl, protocols) {
            if (
              new URL(String(socketUrl), window.location.href).pathname ===
              "/api/notifications/socket"
            ) {
              blockedReconnectAttempts += 1;
              throw new Error("notification reconnect held by Calendar DND smoke");
            }
            return protocols === undefined
              ? new trackedWebSocket(socketUrl)
              : new trackedWebSocket(socketUrl, protocols);
          }
          Object.setPrototypeOf(BlockedNotificationWebSocket, trackedWebSocket);
          BlockedNotificationWebSocket.prototype = trackedWebSocket.prototype;
          Object.defineProperty(window, "WebSocket", {
            configurable: true,
            value: BlockedNotificationWebSocket,
          });

          let releaseEvidence;
          let markEvidenceRequested;
          let evidenceRequestCount = 0;
          let freshEvidenceRequestCount = 0;
          const evidenceRequested = new Promise((resolve) => {
            markEvidenceRequested = resolve;
          });
          const evidenceRelease = new Promise((resolve) => {
            releaseEvidence = resolve;
          });
          const beforeHeldFetch = window.fetch;
          window.fetch = async (input, init) => {
            const rawUrl = typeof input === "string" ? input : input?.url || "";
            const requestUrl = new URL(rawUrl, window.location.href);
            if (requestUrl.pathname === "/api/gcal/events") {
              evidenceRequestCount += 1;
              const fresh = requestUrl.searchParams.get("fresh") === "1";
              if (fresh) freshEvidenceRequestCount += 1;
              markEvidenceRequested({ fresh });
              await evidenceRelease;
            }
            return beforeHeldFetch(input, init);
          };
          try {
            const closingSocket = window.__gcalDndReloadNotificationSocket;
            closingSocket?.close();
            const closedBeforeInterval = await waitFor(
              () => closingSocket?.readyState === WebSocket.CLOSED,
              1000,
            );
            await beforeHeldFetch("/api/notifications/config", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ dnd: { sources: { gcal: true } } }),
            });
            const blockedReconnect = await waitFor(() => blockedReconnectAttempts > 0, 2000);
            await sleep(Math.max(0, Date.parse(eventStart) - Date.now() + 50));
            await beforeHeldFetch("/api/notifications/config", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ dnd: { sources: { gcal: false } } }),
            });
            event.dndSuppressed = true;
            window.__gcalDndReloadEvents.push({
              id: "GCALDNDLIVEDATA",
              title: "Calendar data while notifications are offline",
              calendar: "Probe calendar",
              start: new Date(Date.now() + 600_000).toISOString(),
              end: new Date(Date.now() + 3_600_000).toISOString(),
              allDay: false,
              myStatus: "accepted",
              reminders: [],
              dndSuppressed: false,
              url: "https://calendar.google.com/calendar/event?eid=GCALDNDLIVEDATA",
            });
            const stayedDisconnected =
              closingSocket?.readyState === WebSocket.CLOSED &&
              window.__gcalDndReloadNotificationSocket === closingSocket;
            const downRequest = await Promise.race([
              evidenceRequested,
              sleep(3000).then(() => null),
            ]);
            const downRefreshStarted = evidenceRequestCount > 0 && downRequest != null;
            const downRefreshCacheBacked = downRequest?.fresh === false;
            await sleep(50);
            const dataStayedVisible =
              document.querySelector("#gcalCount")?.textContent === "1" &&
              document.querySelector("#gcalNext")?.textContent.includes(event.title);
            const silentBeforeEvidence =
              !document.querySelector(`[data-notification-id="gcal:${eventId}"]`) &&
              !(window.__gcalDndReloadNative || []).some(
                (notification) => notification.tag === `gcal:${eventId}`,
              ) &&
              !document.querySelector("#gcalWidget")?.classList.contains("has-reminder");
            releaseEvidence();
            const occurrenceKey = JSON.stringify([eventId, eventStart, Date.parse(eventStart)]);
            const evidencePersisted = await waitFor(
              () =>
                Number(
                  localStorage.getItem(
                    `report-viewer-gcal-reminder-dnd-v1:${occurrenceKey}`,
                  ),
                ) > 0,
            );
            const dataUpdatedWhileDown = await waitFor(
              () =>
                document.querySelector("#gcalCount")?.textContent === "2" &&
                document
                  .querySelector("#gcalNext")
                  ?.textContent.includes("Calendar data while notifications are offline"),
            );
            const stayedDisconnectedThroughResponse =
              closingSocket?.readyState === WebSocket.CLOSED &&
              window.__gcalDndReloadNotificationSocket === closingSocket;
            const silentAfterEvidence =
              !document.querySelector(`[data-notification-id="gcal:${eventId}"]`) &&
              !(window.__gcalDndReloadNative || []).some(
                (notification) => notification.tag === `gcal:${eventId}`,
              ) &&
              !document.querySelector("#gcalWidget")?.classList.contains("has-reminder");
            Object.defineProperty(window, "WebSocket", {
              configurable: true,
              value: trackedWebSocket,
            });
            const freshRecoveryStarted = await waitFor(
              () =>
                freshEvidenceRequestCount > 0 &&
                window.__gcalDndReloadNotificationSocket?.readyState === WebSocket.OPEN,
              5000,
            );
            return {
              preloaded,
              closedBeforeInterval,
              blockedReconnect,
              stayedDisconnected,
              downRefreshStarted,
              downRefreshCacheBacked,
              dataStayedVisible,
              silentBeforeEvidence,
              evidencePersisted,
              dataUpdatedWhileDown,
              stayedDisconnectedThroughResponse,
              silentAfterEvidence,
              freshRecoveryStarted,
            };
          } finally {
            releaseEvidence?.();
            window.fetch = beforeHeldFetch;
            Object.defineProperty(window, "WebSocket", {
              configurable: true,
              value: trackedWebSocket,
            });
            await beforeHeldFetch("/api/notifications/config", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ dnd: { sources: { gcal: false } } }),
            }).catch(() => {});
          }
        });
        reloadResult.missedLiveInterval = missedLiveInterval;

        await reloadPage.waitForFunction(
          () =>
            window.__gcalDndReloadNotificationSocket?.readyState === WebSocket.OPEN &&
            document.querySelector("#gcalDnd")?.getAttribute("aria-pressed") === "false",
          { timeout: 5000 },
        );
        await page.bringToFront();
        await reloadPage.waitForFunction(() => document.hidden, { timeout: 3000 });
        const hiddenNativeDelivery = await reloadPage.evaluate(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const eventId = "GCALDNDHIDDENNATIVE";
          const nativeBefore = (window.__gcalDndReloadNative || []).filter(
            (notification) => notification.tag === `gcal:${eventId}`,
          ).length;
          window.__gcalDndReloadEvents.splice(0, window.__gcalDndReloadEvents.length, {
            id: eventId,
            title: "Calendar reminder while tab is hidden",
            calendar: "Probe calendar",
            start: new Date(Date.now() - 100).toISOString(),
            end: new Date(Date.now() + 3_600_000).toISOString(),
            allDay: false,
            myStatus: "accepted",
            reminders: [0],
            dndSuppressed: false,
            url: `https://calendar.google.com/calendar/event?eid=${eventId}`,
          });
          const { refreshGcalNotifications } = await import("/plugins/google/client/legacy/widgets/gcal.js");
          await refreshGcalNotifications();
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            if (
              (window.__gcalDndReloadNative || []).filter(
                (notification) => notification.tag === `gcal:${eventId}`,
              ).length === nativeBefore + 1
            ) {
              break;
            }
            await sleep(20);
          }
          return {
            hidden: document.hidden,
            channelOpen:
              window.__gcalDndReloadNotificationSocket?.readyState === WebSocket.OPEN,
            toast: Boolean(
              document.querySelector(`[data-notification-id="gcal:${eventId}"]`),
            ),
            nativeCount:
              (window.__gcalDndReloadNative || []).filter(
                (notification) => notification.tag === `gcal:${eventId}`,
              ).length - nativeBefore,
            glow: document.querySelector("#gcalWidget")?.classList.contains("has-reminder"),
          };
        });
        reloadResult.hiddenNativeDelivery = hiddenNativeDelivery;
      } finally {
        await reloadPage?.close().catch(() => {});
      }
      const ok =
        r.populated &&
        r.populatedControlsHitTestable &&
        r.emptyControlsHitTestable &&
        r.gmailCoordinateRoundTrip &&
        r.gcalCoordinateRoundTrip &&
        r.failedGmailClickStarted &&
        r.failedGmailEnableRolledBack &&
        r.failedGcalClickStarted &&
        r.failedGcalEnableRolledBack &&
        r.previewsVisibleBefore &&
        r.enabled &&
        r.enabledConfig?.sources?.gmail === true &&
        r.enabledConfig?.sources?.gcal === true &&
        r.countOnly.gmailCount === "2" &&
        r.countOnly.gcalCount === "2" &&
        r.countOnly.gmailCountDisplay !== "none" &&
        r.countOnly.gcalCountDisplay !== "none" &&
        r.countOnly.gmailLatestDisplay === "none" &&
        r.countOnly.gcalNextDisplay === "none" &&
        r.countOnly.gmailAria.includes("2 unread emails") &&
        r.countOnly.gmailAria.includes("Do Not Disturb") &&
        r.countOnly.gcalAria.includes("2 remaining calendar events") &&
        r.countOnly.gcalAria.includes("Do Not Disturb") &&
        r.sourceToastsGone &&
        r.unrelatedStayed &&
        JSON.stringify(r.gmailCards) === JSON.stringify(["GDNDSMOKE1", "GDNDSMOKE2"]) &&
        r.gcalCardsReady &&
        JSON.stringify(r.gcalCards) === JSON.stringify(["GCALDNDSMOKE1", "GCALDNDSMOKE2"]) &&
        r.reminderSilentDuringDnd &&
        r.persistedReminderSuppression &&
        r.pendingFailureIntercepted &&
        r.newerPolicyAppliedWhilePending &&
        r.failedConfigWrites === 3 &&
        r.disabled &&
        r.disabledConfig?.sources?.gmail === false &&
        r.disabledConfig?.sources?.gcal === false &&
        r.suppressedReminderDidNotReplay &&
        r.freshReminderAlerted &&
        reloadResult?.persisted &&
        reloadResult.toast === false &&
        reloadResult.missedToast === false &&
        reloadResult.missedPersisted &&
        reloadResult.glow === false &&
        reloadResult.nativeCount === 0 &&
        reloadResult.dnd === "false" &&
        reloadResult.epochRace?.toast === false &&
        reloadResult.epochRace.nativeCount === 0 &&
        reloadResult.epochRace.glow === false &&
        reloadResult.newerOccurrence?.toast &&
        reloadResult.newerOccurrence.nativeCount === 1 &&
        reloadResult.newerOccurrence.glow &&
        reloadResult.acknowledgedReschedule?.firstAlerted &&
        reloadResult.acknowledgedReschedule.acknowledged &&
        reloadResult.acknowledgedReschedule.secondAlerted &&
        reloadResult.missedLiveInterval?.preloaded &&
        reloadResult.missedLiveInterval.closedBeforeInterval &&
        reloadResult.missedLiveInterval.blockedReconnect &&
        reloadResult.missedLiveInterval.stayedDisconnected &&
        reloadResult.missedLiveInterval.downRefreshStarted &&
        reloadResult.missedLiveInterval.downRefreshCacheBacked &&
        reloadResult.missedLiveInterval.dataStayedVisible &&
        reloadResult.missedLiveInterval.silentBeforeEvidence &&
        reloadResult.missedLiveInterval.evidencePersisted &&
        reloadResult.missedLiveInterval.dataUpdatedWhileDown &&
        reloadResult.missedLiveInterval.stayedDisconnectedThroughResponse &&
        reloadResult.missedLiveInterval.silentAfterEvidence &&
        reloadResult.missedLiveInterval.freshRecoveryStarted &&
        reloadResult.hiddenNativeDelivery?.hidden &&
        reloadResult.hiddenNativeDelivery.channelOpen &&
        reloadResult.hiddenNativeDelivery.toast &&
        reloadResult.hiddenNativeDelivery.nativeCount === 1 &&
        reloadResult.hiddenNativeDelivery.glow;
      record(
        "Gmail and Calendar DND keep count-only widgets and silence reminders without replay",
        ok,
        JSON.stringify({ ...r, reloadResult }),
      );
    } catch (e) {
      record(
        "Gmail and Calendar DND keep count-only widgets and silence reminders without replay",
        false,
        e.message,
      );
    }

    // Native keyboard activation must stay with the focused DND buttons. The
    // shell also binds bare Enter in normal mode, so this catches regressions
    // where it consumes the event and pops a workspace window out instead.
    try {
      // The real credential-less poll can replace G1a's populated fixtures at
      // any instant. Keep only these two test targets visible while exercising
      // native keys; production visibility is covered by the populated/empty
      // widget checks above.
      await page.evaluate(() => {
        document.querySelector("#linearDnd")?.style.setProperty("display", "inline-flex");
        document.querySelector("#slackDnd")?.style.setProperty("display", "inline-flex");
      });
      await page.focus("#linearDnd");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () =>
          document.querySelector("#linearDnd")?.getAttribute("aria-pressed") === "true" &&
          document.querySelector("#linearDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );
      const linearKeptFocus = await page.evaluate(
        () => document.activeElement === document.querySelector("#linearDnd"),
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () =>
          document.querySelector("#linearDnd")?.getAttribute("aria-pressed") === "false" &&
          document.querySelector("#linearDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );

      await page.focus("#slackDnd");
      await page.keyboard.press("Space");
      await page.waitForFunction(
        () =>
          document.querySelector("#slackDnd")?.getAttribute("aria-pressed") === "true" &&
          document.querySelector("#slackDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );
      const slackKeptFocus = await page.evaluate(
        () => document.activeElement === document.querySelector("#slackDnd"),
      );
      await page.keyboard.press("Space");
      await page.waitForFunction(
        () =>
          document.querySelector("#slackDnd")?.getAttribute("aria-pressed") === "false" &&
          document.querySelector("#slackDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );
      const stayedInWorkspace = await page.$eval("#serviceNavigation", (nav) => nav.hidden);

      await page.evaluate(() => {
        document.querySelector("#linearDnd")?.style.removeProperty("display");
        document.querySelector("#slackDnd")?.style.removeProperty("display");
        document.querySelector("#serviceBack")?.click();
      });

      record(
        "Global Linear and Slack DND support native Enter and Space without changing views",
        linearKeptFocus && slackKeptFocus && stayedInWorkspace,
        `linearFocus=${linearKeptFocus} slackFocus=${slackKeptFocus} workspace=${stayedInWorkspace}`,
      );
    } catch (e) {
      await page.evaluate(async () => {
        document.querySelector("#linearDnd")?.style.removeProperty("display");
        document.querySelector("#slackDnd")?.style.removeProperty("display");
        document.querySelector("#serviceBack")?.click();
        await fetch("/api/notifications/config", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dnd: { sources: { linear: false, slack: false } } }),
        }).catch(() => {});
        const [linearWidget, slackWidget] = await Promise.all([
          import("/plugins/linear/client/legacy/widgets/linear.js"),
          import("/plugins/slack/client/legacy/widgets/slack.js"),
        ]);
        await Promise.all([
          linearWidget.refreshLinearNotifications(),
          slackWidget.refreshSlackNotifications(),
        ]).catch(() => {});
      });
      record("Global Linear and Slack DND support native Enter and Space without changing views", false, e.message);
    }

    try {
      await page.evaluate(() => {
        document.querySelector("#gmailDnd")?.style.setProperty("display", "inline-flex");
        document.querySelector("#gcalDnd")?.style.setProperty("display", "inline-flex");
      });
      await page.focus("#gmailDnd");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () =>
          document.querySelector("#gmailDnd")?.getAttribute("aria-pressed") === "true" &&
          document.querySelector("#gmailDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );
      const gmailKeptFocus = await page.evaluate(
        () => document.activeElement === document.querySelector("#gmailDnd"),
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () =>
          document.querySelector("#gmailDnd")?.getAttribute("aria-pressed") === "false" &&
          document.querySelector("#gmailDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );

      await page.focus("#gcalDnd");
      await page.keyboard.press("Space");
      await page.waitForFunction(
        () =>
          document.querySelector("#gcalDnd")?.getAttribute("aria-pressed") === "true" &&
          document.querySelector("#gcalDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );
      const gcalKeptFocus = await page.evaluate(
        () => document.activeElement === document.querySelector("#gcalDnd"),
      );
      await page.keyboard.press("Space");
      await page.waitForFunction(
        () =>
          document.querySelector("#gcalDnd")?.getAttribute("aria-pressed") === "false" &&
          document.querySelector("#gcalDnd")?.getAttribute("aria-disabled") !== "true",
        { timeout: 5000 },
      );

      await page.evaluate(() => {
        document.querySelector("#gmailDnd")?.style.removeProperty("display");
        document.querySelector("#gcalDnd")?.style.removeProperty("display");
      });
      record(
        "Gmail and Calendar DND support native Enter and Space activation",
        gmailKeptFocus && gcalKeptFocus,
        `gmailFocus=${gmailKeptFocus} gcalFocus=${gcalKeptFocus}`,
      );
    } catch (e) {
      await page.evaluate(async () => {
        document.querySelector("#gmailDnd")?.style.removeProperty("display");
        document.querySelector("#gcalDnd")?.style.removeProperty("display");
        await fetch("/api/notifications/config", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dnd: { sources: { gmail: false, gcal: false } } }),
        }).catch(() => {});
        const [gmailWidget, gcalWidget] = await Promise.all([
          import("/plugins/google/client/legacy/widgets/gmail.js"),
          import("/plugins/google/client/legacy/widgets/gcal.js"),
        ]);
        await Promise.all([
          gmailWidget.refreshGmailNotifications(),
          gcalWidget.refreshGcalNotifications(),
        ]).catch(() => {});
      });
      record(
        "Gmail and Calendar DND support native Enter and Space activation",
        false,
        e.message,
      );
    }

    // G2 — a focused tab has a real Slack notification subscription. A fresh
    // unified Slack delta must become ONE transient toast (not a watchdog row);
    // this pins the focused-tab black hole where native OS delivery was
    // suppressed even though no in-app subscriber could receive the alert.
    try {
      const r = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const title = "Slack toast smoke";
        const body = "Focused-tab thread reply";
        const latestTs = (Date.now() / 1000).toFixed(6);
        const watchdogBefore =
          document.querySelector("#notifWatchdogCount")?.textContent || "";
        const response = await fetch("/api/notifications/_test/source-cache", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "slack",
            data: {
              // Keep the legacy widget from attempting directory enrichment:
              // this smoke server deliberately has no Slack credential.
              configured: false,
              notifications: [
                {
                  id: "DSMOKETOAST",
                  type: "im",
                  direct: true,
                  title,
                  summary: body,
                  latestTs,
                },
              ],
            },
          }),
        });
        await sleep(700);
        const matching = [...document.querySelectorAll(".toast")]
          .filter(
            (toast) =>
              !toast.classList.contains("dismissing") &&
              toast.querySelector(".toast-title")?.textContent === title,
          );
        const bodies = matching.map(
          (toast) =>
            toast.querySelector(".toast-body")?.textContent || "",
        );
        const tagged = matching.every(
          (toast) =>
            toast.dataset.notificationId === "slack:DSMOKETOAST" &&
            toast.dataset.notificationTs === latestTs,
        );
        const watchdogAfter =
          document.querySelector("#notifWatchdogCount")?.textContent || "";
        const initialToast = matching[0];
        const timerAnimation = initialToast?.querySelector(".toast-timer")
          ?.getAnimations()[0];
        const timerBefore = timerAnimation?.currentTime;
        const publishDisplayMetadata = (summary) => fetch("/api/notifications/_test/source-cache", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: "slack",
            data: {
              configured: false,
              notifications: [{
                id: "DSMOKETOAST", type: "im", direct: true,
                title: "#abc-roadmaps", summary, latestTs,
              }],
            },
          }),
        });
        await publishDisplayMetadata("Reply from @Wren");
        await sleep(200);
        const enrichedToasts = [...document.querySelectorAll(
          '.toast[data-notification-id="slack:DSMOKETOAST"]:not(.dismissing)',
        )];
        const metadataPatchedInPlace = enrichedToasts.length === 1 &&
          enrichedToasts[0] === initialToast &&
          initialToast.querySelector(".toast-title")?.textContent === "#abc-roadmaps" &&
          initialToast.querySelector(".toast-body")?.textContent === "Reply from @Wren" &&
          initialToast.dataset.notificationTs === latestTs;
        const metadataKeptTimer = timerAnimation != null &&
          initialToast.querySelector(".toast-timer")?.getAnimations()[0] === timerAnimation &&
          timerAnimation.currentTime >= timerBefore;
        const { showNotification } = await import("/js/notifications/toasts.js");
        const newerTs = (Number.parseFloat(latestTs) + 1).toFixed(6);
        const newerToast = showNotification({
          title: "Newer Slack toast",
          notificationId: "slack:DSMOKETOAST",
          notificationTs: newerTs,
        });
        await publishDisplayMetadata("Older event name repair");
        await sleep(150);
        const metadataProtectedNewer = newerToast?.querySelector(".toast-title")
          ?.textContent === "Newer Slack toast";
        // Messages emits this exact receipt after manual focus exposes an
        // authoritative row. The matching transient toast should retire just as
        // it does when the toast itself is clicked, but genuinely newer activity
        // that has not reached the visible watermark must remain.
        window.dispatchEvent(
          new CustomEvent("slack:message-read", {
            detail: { notificationId: "DSMOKETOAST", throughTs: latestTs },
          }),
        );
        await sleep(250);
        const goneOnRead = matching.every((toast) => !toast.isConnected);
        const newerPreserved = newerToast?.isConnected === true;
        newerToast?.remove();

        // Ordinary all-level channel cards are FYI and intentionally have no
        // native OS fallback. When such a delta lands while the page is away,
        // its DOM toast must stay for the user's return instead of expiring
        // unseen after five seconds.
        const originalHasFocus = document.hasFocus;
        let awayToast = null;
        let awaySticky = false;
        let awayCoalesced = false;
        let awayTimerHidden = false;
        let awayReleasedOnReturn = false;
        let awayGoneAfterReturnCountdown = false;
        let awayStackBounded = false;
        let awayStackNewestRetained = false;
        let awayStackOldestEvicted = false;
        let awayStackCleaned = false;
        try {
          Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: () => false,
          });
          const awayTitle = "Background Slack FYI";
          const awayTs = (Number.parseFloat(latestTs) + 2).toFixed(6);
          await fetch("/api/notifications/_test/source-cache", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              source: "slack",
              data: {
                configured: false,
                notifications: [{
                  id: "CSMOKEAWAY",
                  type: "channel",
                  direct: false,
                  level: "all",
                  title: awayTitle,
                  summary: "Delivered while the tab is away",
                  latestTs: awayTs,
                }],
              },
            }),
          });
          await sleep(700);
          awayToast = [...document.querySelectorAll(".toast")]
            .find((toast) =>
              toast.querySelector(".toast-title")?.textContent === awayTitle
            ) || null;
          awaySticky = awayToast?.dataset.sticky === "1";

          const newerAwayTs = (Number.parseFloat(awayTs) + 1).toFixed(6);
          await fetch("/api/notifications/_test/source-cache", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              source: "slack",
              data: {
                configured: false,
                notifications: [{
                  id: "CSMOKEAWAY",
                  type: "channel",
                  direct: false,
                  level: "all",
                  title: awayTitle,
                  summary: "Newer activity while the tab is away",
                  latestTs: newerAwayTs,
                }],
              },
            }),
          });
          await sleep(300);
          const activeAwayToasts = [...document.querySelectorAll(
            '.toast[data-notification-id="slack:CSMOKEAWAY"]',
          )].filter((toast) => !toast.classList.contains("dismissing"));
          awayToast = activeAwayToasts[0] || null;
          awayCoalesced =
            activeAwayToasts.length === 1 &&
            awayToast?.dataset.notificationTs === newerAwayTs &&
            awayToast?.querySelector(".toast-body")?.textContent ===
              "Newer activity while the tab is away";
          const retainedTimer = awayToast?.querySelector(".toast-timer");
          awayTimerHidden =
            Boolean(retainedTimer) &&
            getComputedStyle(retainedTimer).visibility === "hidden" &&
            getComputedStyle(retainedTimer).animationName === "none";
        } finally {
          Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: originalHasFocus,
          });
        }
        // Returning to the app releases only retained product FYIs: their
        // countdown starts now (not unseen in the background), then the toast
        // retires just like one delivered in the foreground.
        window.dispatchEvent(new Event("focus"));
        await sleep(100);
        const awayTimer = awayToast?.querySelector(".toast-timer");
        awayReleasedOnReturn =
          awayToast?.isConnected === true &&
          awayToast?.dataset.sticky !== "1" &&
          awayToast?.dataset.stackEvictable !== "1" &&
          getComputedStyle(awayTimer).animationName === "toast-timer";
        const { TOAST_MS } = await import("/js/core/constants.js");
        await sleep(TOAST_MS + 450);
        awayGoneAfterReturnCountdown = awayToast?.isConnected === false;
        await fetch("/api/notifications/ack", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "slack:CSMOKEAWAY",
            command: "dismiss",
            widgetId: "global-center",
          }),
        });
        await sleep(250);
        const awayGoneOnServerDismiss =
          awayToast?.isConnected === false &&
          !document.querySelector(
            '.toast[data-notification-id="slack:CSMOKEAWAY"]:not(.dismissing)',
          );
        awayToast?.remove();

        // Several conversations can advance together during catch-up. Their
        // away-retained FYIs must still obey the global stack bound, keeping
        // the newest previews without weakening fail-loud system stickies.
        const stackIds = [];
        try {
          Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: () => false,
          });
          const { NOTIFICATION_STACK_MAX } = await import("/js/core/constants.js");
          const hardStickyCount = [...document.querySelectorAll(
            '.toast[data-sticky="1"]:not([data-stack-evictable="1"])',
          )].filter((toast) => !toast.classList.contains("dismissing")).length;
          const expectedCount = Math.max(0, NOTIFICATION_STACK_MAX - hardStickyCount);
          const stackBaseTs = Number.parseFloat(latestTs) + 10;
          const stackSize = NOTIFICATION_STACK_MAX + 2;
          const notifications = Array.from(
            { length: stackSize },
            (_, index) => {
              const id = `CSMOKECAP${index}`;
              stackIds.push(`slack:${id}`);
              return {
                id,
                type: "channel",
                direct: false,
                level: "all",
                title: `Background Slack burst ${index}`,
                summary: `Burst item ${index}`,
                // Production builds Slack cards newest-first. DOM insertion
                // order therefore cannot identify which preview is oldest.
                latestTs: (stackBaseTs + stackSize - index).toFixed(6),
              };
            },
          );
          const stackResponse = await fetch("/api/notifications/_test/source-cache", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              source: "slack",
              data: { configured: false, notifications },
            }),
          });
          await sleep(700);
          const stackToasts = [...document.querySelectorAll(".toast")]
            .filter(
              (toast) =>
                !toast.classList.contains("dismissing") &&
                toast.dataset.notificationId?.startsWith("slack:CSMOKECAP"),
            );
          awayStackBounded =
            stackResponse.ok &&
            stackToasts.length === expectedCount &&
            stackToasts.every(
              (toast) =>
                toast.dataset.sticky === "1" &&
                toast.dataset.stackEvictable === "1",
            );
          awayStackNewestRetained =
            expectedCount === 0 ||
            stackToasts.some(
              (toast) => toast.dataset.notificationId === stackIds[0],
            );
          awayStackOldestEvicted = !stackToasts.some(
            (toast) => toast.dataset.notificationId === stackIds.at(-1),
          );
        } finally {
          Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: originalHasFocus,
          });
        }
        for (const id of stackIds) {
          await fetch("/api/notifications/ack", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, command: "dismiss", widgetId: "global-center" }),
          });
        }
        await sleep(250);
        awayStackCleaned = ![...document.querySelectorAll(".toast")]
          .some((toast) => toast.dataset.notificationId?.startsWith("slack:CSMOKECAP"));
        return {
          status: response.status,
          count: matching.length,
          bodies,
          tagged,
          metadataPatchedInPlace,
          metadataKeptTimer,
          metadataProtectedNewer,
          goneOnRead,
          newerPreserved,
          awaySticky,
          awayCoalesced,
          awayTimerHidden,
          awayReleasedOnReturn,
          awayGoneAfterReturnCountdown,
          awayGoneOnServerDismiss,
          awayStackBounded,
          awayStackNewestRetained,
          awayStackOldestEvicted,
          awayStackCleaned,
          watchdogBefore,
          watchdogAfter,
        };
      });
      const ok =
        r.status === 200 &&
        r.count === 1 &&
        r.bodies[0] === "Focused-tab thread reply" &&
        r.tagged &&
        r.metadataPatchedInPlace &&
        r.metadataKeptTimer &&
        r.metadataProtectedNewer &&
        r.goneOnRead &&
        r.newerPreserved &&
        r.awaySticky &&
        r.awayCoalesced &&
        r.awayTimerHidden &&
        r.awayReleasedOnReturn &&
        r.awayGoneAfterReturnCountdown &&
        r.awayGoneOnServerDismiss &&
        r.awayStackBounded &&
        r.awayStackNewestRetained &&
        r.awayStackOldestEvicted &&
        r.awayStackCleaned &&
        r.watchdogAfter === r.watchdogBefore;
      record(
        "Slack toasts retire on view while a background FYI counts down after return",
        ok,
        JSON.stringify(r),
      );
    } catch (e) {
      record(
        "Slack toasts retire on view while a background FYI counts down after return",
        false,
        e.message,
      );
    }

    // G3 — watchdog: ONE coalesced degraded toast; dismissing it keeps the pill
    // warning lit (the user's ask); degraded rows carry no destructive ×.
    try {
      const r = await page.evaluate(async () => {
        const post = (body) =>
          fetch("/api/notifications/_test/system", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const degradedToasts = () =>
          [...document.querySelectorAll(".toast")].filter(
            (t) =>
              (t.querySelector(".toast-title")?.textContent || "") === "Notifications degraded" &&
              !t.classList.contains("dismissing"),
          );
        const count = () => document.querySelector("#notifWatchdogCount")?.textContent || "";
        const pillVisible = () => {
          const p = document.querySelector("#notifWatchdog");
          return !!p && !p.hidden;
        };
        // two distinct degraded sources -> must coalesce to ONE toast
        await post({ type: "source-degraded", key: "health:alpha", title: "alpha: degraded", body: "a", priority: "fyi" });
        await post({ type: "source-degraded", key: "health:beta", title: "beta: degraded", body: "b", priority: "fyi" });
        await sleep(500);
        const coalesced = degradedToasts().length;
        const pillBefore = pillVisible();
        const countBefore = count();
        // dismiss the toast (LOCAL ack) — the pill must survive
        degradedToasts()[0]?.click();
        await sleep(300);
        const toastGone = degradedToasts().length === 0;
        const pillAfter = pillVisible();
        const countAfter = count();
        // dropdown must list both conditions with NO dismiss × (auto-resolving)
        document.querySelector("#notifWatchdogToggle")?.click();
        await sleep(200);
        const rows = document.querySelectorAll("#notifWatchdogDropdown .notif-watchdog-row[data-id]").length;
        const dismissBtns = document.querySelectorAll("#notifWatchdogDropdown [data-dismiss]").length;
        document.querySelector("#notifWatchdogToggle")?.click(); // close it
        return { coalesced, pillBefore, countBefore, toastGone, pillAfter, countAfter, rows, dismissBtns };
      });
      const ok =
        r.coalesced === 1 &&
        r.pillBefore &&
        r.countBefore === "2" &&
        r.toastGone &&
        r.pillAfter &&
        r.countAfter === "2" &&
        r.rows === 2 &&
        r.dismissBtns === 0;
      record("watchdog: one coalesced toast, dismiss keeps the pill, no × on degraded rows", ok, JSON.stringify(r));
    } catch (e) {
      record("watchdog: one coalesced toast, dismiss keeps the pill, no × on degraded rows", false, e.message);
    }

    // G4 — a runaway-process system card renders a "Kill process <pid>" button in
    // BOTH the sticky toast and the watchdog dropdown row, and clicking it POSTs
    // the pid to /api/notifications/kill-process.
    try {
      const r = await page.evaluate(async () => {
        const post = (body) =>
          fetch("/api/notifications/_test/system", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const killCalls = [];
        const origFetch = window.fetch;
        window.fetch = (url, opts) => {
          // Short-circuit the kill POST with a synthetic 200 so no real >=400
          // reaches the network (the leak monitor is off on the smoke server, so
          // a live call would 409 and trip the bad-response guard). We only need
          // to prove the FE fires the request with the right pid + URL.
          if (String(url).includes("/api/notifications/kill-process")) {
            try {
              killCalls.push(JSON.parse(opts.body));
            } catch {}
            return Promise.resolve(new Response('{"ok":true,"killed":true}', { status: 200 }));
          }
          return origFetch(url, opts);
        };
        await post({
          type: "runaway-process",
          key: "runaway-424242",
          title: "Runaway orphan process (pid 424242)",
          body: 'pid 424242 is tty-less. Originated from workspace "demo".',
          priority: "action",
          raw: { pid: 424242, killable: true },
        });
        await sleep(500);
        const toastKill = document.querySelector(".toast .notif-toast-kill");
        const toastKillHas = Boolean(toastKill) && /424242/.test(toastKill.textContent || "");
        document.querySelector("#notifWatchdogToggle")?.click();
        await sleep(200);
        const dropKill = document.querySelector(
          '#notifWatchdogDropdown .notif-watchdog-kill[data-kill-pid="424242"]',
        );
        const dropKillExists = Boolean(dropKill);
        dropKill?.click();
        await sleep(400);
        document.querySelector("#notifWatchdogToggle")?.click();
        window.fetch = origFetch;
        return { toastKillHas, dropKillExists, killCalls };
      });
      const ok = r.toastKillHas && r.dropKillExists && r.killCalls.some((c) => c.pid === 424242);
      record("watchdog: runaway card shows a Kill button (toast+dropdown) that POSTs the pid", ok, JSON.stringify(r));
    } catch (e) {
      record("watchdog: runaway card shows a Kill button (toast+dropdown) that POSTs the pid", false, e.message);
    }

    // G5 — a leaked-daemons card renders a "Clean up leaked daemons" button in
    // BOTH the sticky toast and the watchdog dropdown row; clicking it POSTs
    // /api/notifications/clean-leaked-daemons and hides the card at once. The
    // card comes back when the server does NOT report it cleared (a mocked
    // `unverified` answer, since the leak monitor is off on the smoke server),
    // and stays hidden after the toast's button gets `cleared:true`. A card
    // with no probe residue has no button; re-reported with residue, its toast
    // is rebuilt with one. Every POST is JSON (the route 415s anything else).
    try {
      const r = await page.evaluate(async () => {
        const post = (body) =>
          fetch("/api/notifications/_test/system", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const cleanCalls = [];
        const answers = [
          '{"ok":false,"reason":"unverified","cleared":false}',
          '{"ok":true,"killed":3,"forced":0,"remaining":0,"cleared":true}',
        ];
        let release;
        const origFetch = window.fetch;
        window.fetch = (url, opts) => {
          if (String(url).includes("/api/notifications/clean-leaked-daemons")) {
            const answer = answers[cleanCalls.length];
            let json = false;
            try {
              JSON.parse(opts?.body);
              json = true;
            } catch {
              /* not JSON */
            }
            const type = new Headers(opts?.headers || {}).get("content-type") || "";
            cleanCalls.push(`${opts?.method || "GET"} ${type.startsWith("application/json") && json ? "json" : "not-json"}`);
            return new Promise((resolve) => {
              release = () => resolve(new Response(answer, { status: 200 }));
            });
          }
          return origFetch(url, opts);
        };
        const cleanToastBtn = () =>
          [...document.querySelectorAll(".toast .notif-toast-kill")].find((b) =>
            /Clean up/.test(b.textContent || ""),
          );
        await post({
          type: "leaked-daemons",
          key: "leaked-daemons",
          title: "1 leaked terminal daemon",
          body: "ptyhost daemons whose server is gone. 1 in /Users/x/.dev-state: not probe residue.",
          priority: "fyi",
          raw: { count: 1, dirs: ["/Users/x/.dev-state"], cleanable: 0 },
        });
        await sleep(500);
        const noResidueNoButton = !cleanToastBtn();
        await post({
          type: "leaked-daemons",
          key: "leaked-daemons",
          title: "2 leaked terminal daemons",
          body: "ptyhost daemons whose server is gone. Use the Clean up button below.",
          priority: "fyi",
          raw: { count: 2, dirs: ["/tmp/x"], cleanable: 2 },
        });
        await sleep(500);
        const toastBtn = cleanToastBtn();
        const toastRebuilt =
          Boolean(toastBtn) &&
          [...document.querySelectorAll(".toast")].filter((t) =>
            /leaked terminal daemon/.test(t.textContent || ""),
          ).length === 1 &&
          /2 leaked terminal daemons/.test(toastBtn.closest(".toast")?.textContent || "");
        // The dropdown's open state carries over from earlier checks, and a
        // closed dropdown keeps stale rows: open it explicitly before each look.
        const dropdown = () => document.querySelector("#notifWatchdogDropdown");
        const wasOpen = dropdown() && !dropdown().hidden;
        const setOpen = async (open) => {
          if (Boolean(dropdown() && !dropdown().hidden) !== open) {
            document.querySelector("#notifWatchdogToggle")?.click();
            await sleep(200);
          }
        };
        const row = () => dropdown()?.querySelector('[data-id="system:leaked-daemons"]');
        await setOpen(true);
        const dropBtn = dropdown()?.querySelector(
          '.notif-watchdog-kill[data-clean-leaked="system:leaked-daemons"]',
        );
        const dropBtnExists = Boolean(dropBtn);
        dropBtn?.click();
        await sleep(200);
        await setOpen(true);
        const rowHiddenWhilePending = !row();
        release?.();
        await sleep(300);
        await setOpen(true);
        const rowBackAfterNotCleared = Boolean(row());
        // The toast's own button, answered `cleared:true`: the card stays gone.
        toastBtn?.click();
        await sleep(200);
        release?.();
        await sleep(300);
        await setOpen(true);
        const rowGoneAfterCleared = !row();
        await setOpen(Boolean(wasOpen));
        window.fetch = origFetch;
        // Retire the fixture card so later checks see a quiet pill.
        await fetch("/api/notifications/ack", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "system:leaked-daemons", command: "dismiss", widgetId: "global-center" }),
        }).catch(() => {});
        return {
          noResidueNoButton,
          toastRebuilt,
          toastBtn: Boolean(toastBtn),
          dropBtnExists,
          cleanCalls,
          rowHiddenWhilePending,
          rowBackAfterNotCleared,
          rowGoneAfterCleared,
        };
      });
      const ok =
        r.toastBtn &&
        r.dropBtnExists &&
        r.noResidueNoButton &&
        r.toastRebuilt &&
        r.cleanCalls.length === 2 &&
        r.cleanCalls.every((m) => m === "POST json") &&
        r.rowHiddenWhilePending &&
        r.rowBackAfterNotCleared &&
        r.rowGoneAfterCleared;
      record("watchdog: leaked-daemons card shows a Clean up button (toast+dropdown) that POSTs, rolls back unless cleared", ok, JSON.stringify(r));
    } catch (e) {
      record("watchdog: leaked-daemons card shows a Clean up button (toast+dropdown) that POSTs, rolls back unless cleared", false, e.message);
    }

    // G5b — a system card with an https deepLink (the "Slack stopped sending
    // live events" card) offers its fix-it link, labelled by raw.linkLabel, in
    // BOTH the sticky toast (opens a new tab; the toast stays) and the dropdown
    // row (a real <a target=_blank>). The card auto-resolves server-side, so a
    // toast click is a local ack (pill stays lit) and its row has no ×. A
    // non-https deepLink gets no link at all.
    {
      const linkCheck =
        "watchdog: a system card's https deepLink is an Open link (toast+dropdown); slack-events-silent auto-resolves";
      try {
        const r = await page.evaluate(async () => {
          const post = (body) =>
            fetch("/api/notifications/_test/system", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            });
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const href = "https://api.slack.com/apps/ASMOKEPROBE1/event-subscriptions";
          const opened = [];
          const origOpen = window.open;
          window.open = (url, target, features) => {
            opened.push({ url: String(url), target, features });
            return null;
          };
          const toastOf = (title) =>
            [...document.querySelectorAll(".toast")].find(
              (t) =>
                (t.querySelector(".toast-title")?.textContent || "") === title &&
                !t.classList.contains("dismissing"),
            );
          await post({
            type: "slack-events-silent",
            key: "slack-events-silent",
            title: "Slack stopped sending live events",
            body: "Turn them back on in the app's Event Subscriptions settings.",
            priority: "action",
            deepLink: href,
            raw: { linkLabel: "Open Event Subscriptions" },
          });
          await post({
            type: "smoke-plain-link",
            key: "smoke-plain-link",
            title: "Smoke plain link",
            body: "not https",
            priority: "fyi",
            deepLink: "#open=slack:CSMOKE",
          });
          await sleep(500);
          const toast = toastOf("Slack stopped sending live events");
          const toastBtn = toast?.querySelector(".notif-toast-kill");
          const toastLabel = toastBtn?.textContent || "";
          toastBtn?.click();
          await sleep(100);
          const toastStays = Boolean(toastOf("Slack stopped sending live events"));
          const plainToastHasNoLink = Boolean(toastOf("Smoke plain link")) &&
            !toastOf("Smoke plain link")?.querySelector(".notif-toast-kill");
          // A click on the toast body is a LOCAL ack: the toast goes, the pill stays.
          toastOf("Slack stopped sending live events")?.click();
          await sleep(300);
          const toastGoneOnAck = !toastOf("Slack stopped sending live events");
          const dropdown = () => document.querySelector("#notifWatchdogDropdown");
          if (!dropdown() || dropdown().hidden) {
            document.querySelector("#notifWatchdogToggle")?.click();
            await sleep(200);
          }
          const row = dropdown()?.querySelector('[data-id="system:slack-events-silent"]');
          const link = row?.querySelector("a.notif-watchdog-link");
          const rowLink = link
            ? { href: link.getAttribute("href"), target: link.getAttribute("target"), rel: link.getAttribute("rel"), text: link.textContent }
            : null;
          const rowHasNoDismiss = Boolean(row) && !row.querySelector("[data-dismiss]");
          const plainRowHasNoLink = !dropdown()
            ?.querySelector('[data-id="system:smoke-plain-link"]')
            ?.querySelector("a.notif-watchdog-link");
          document.querySelector("#notifWatchdogToggle")?.click(); // close it
          window.open = origOpen;
          // Retire both fixture cards so later checks see a quiet pill.
          for (const id of ["system:slack-events-silent", "system:smoke-plain-link"]) {
            await fetch("/api/notifications/ack", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id, command: "dismiss", widgetId: "global-center" }),
            }).catch(() => {});
          }
          return { toastLabel, opened, toastStays, plainToastHasNoLink, toastGoneOnAck, rowLink, rowHasNoDismiss, plainRowHasNoLink };
        });
        const ok =
          r.toastLabel === "Open Event Subscriptions" &&
          r.opened.length === 1 &&
          r.opened[0].url === "https://api.slack.com/apps/ASMOKEPROBE1/event-subscriptions" &&
          r.opened[0].target === "_blank" &&
          /noopener/.test(r.opened[0].features || "") &&
          r.toastStays &&
          r.plainToastHasNoLink &&
          r.toastGoneOnAck &&
          r.rowLink?.href === "https://api.slack.com/apps/ASMOKEPROBE1/event-subscriptions" &&
          r.rowLink?.target === "_blank" &&
          /noopener/.test(r.rowLink?.rel || "") &&
          r.rowLink?.text === "Open Event Subscriptions" &&
          r.rowHasNoDismiss &&
          r.plainRowHasNoLink;
        record(linkCheck, ok, JSON.stringify(r));
      } catch (e) {
        record(linkCheck, false, e.message);
      }
    }

    // G6 — the stopped-Claude-sessions chip (widgets/agent-stops.js). This page
    // has no stops, so the chip is hidden. A fixture page in its OWN browser
    // context (fresh storage: it never restores this page's workspace, so it
    // attaches none of its terminals) sees only injected summaries: the
    // probe-mode inventory seam (terminals.js __terminalInventoryTransform,
    // 5.18) turns every inventory, pushed or polled, into the fixture rows, and
    // __reapplyTerminalInventory delivers a change; GET /api/terminals answers
    // with them too (an older server's poll), and the continue POST
    // is recorded and held until the check answers it. The stops present at
    // load show as a count with no toast; dead, review, running, junk-shaped
    // and old-server (no `stop` key) rows show nothing; a NEW stop after the
    // baseline raises exactly one toast and a second one updates it in place;
    // Continue all POSTs JSON naming exactly the continuable rows shown and
    // marks them pending; a `draft` answer keeps that row with its reason while
    // the continued ones leave; a 404 (an older server) restores the row with
    // an error toast; with no stops left the chip hides and the toast goes.
    {
      const stopsCheck =
        "agent stops chip: silent baseline, one coalesced toast, Continue all posts the shown rows, per-row outcomes";
      let stopsContext = null;
      try {
        const mainHidden = await page.evaluate(() => document.querySelector("#agentStopsWidget")?.hidden === true);
        const now = Date.now();
        const iso = (msAgo) => new Date(now - msAgo).toISOString();
        const stop = (reason, label, continuable, msAgo, message) => ({
          reason, label, continuable, error: "server_error", message, at: iso(msAgo), source: "hook",
        });
        const finished = (s) => ({
          state: "finished", kind: "claude", updatedAt: iso(90_000), pulseUntil: null, ...(s ? { stop: s } : {}),
        });
        const running = () => ({ state: "running", kind: "claude", updatedAt: iso(120_000), pulseUntil: null });
        const row = (id, activity, extra = {}) => ({
          id, cwd: "/tmp/smoke-stops", alive: true, exitCode: null, activity, review: false, ...extra,
        });
        const sleepStop = stop("sleep", "Computer slept", true, 12 * 60_000,
          "API Error: Your computer went to sleep mid-response. The response above may be incomplete.");
        const gatewayStop = stop("gateway", "Gateway error", true, 20_000, "API Error: 502 Inference connection failed");
        const networkStop = stop("network", "Connection lost", true, 10_000, "API Error: Connection lost mid-response");
        const fixtureRows = [
          row("stop-sleep", finished(sleepStop)),
          row("stop-limit", finished({ ...stop("rate-limit", "Usage limit", false, 5 * 60_000, "API Error: 429 rate limited"), error: "rate_limit" })),
          row("stop-review", finished(stop("no-account", "No Claude account (503)", true, 60_000, "API Error: 503")), { review: true }),
          row("stop-dead", finished(stop("server", "API error", true, 60_000, "API Error: 500")), { alive: false }),
          row("stop-old", finished(null)),
          row("stop-junk", finished({ reason: "sleep", label: "Computer slept" })),
          row("stop-running", { ...running(), stop: stop("server", "API error", true, 60_000, "API Error: 500") }),
          row("stop-gateway", running()),
          row("stop-net", running()),
        ];
        stopsContext = await browser.createBrowserContext();
        const stopsPage = await stopsContext.newPage();
        stopsPage.on("console", (msg) => {
          const text = msg.text();
          if (VERBOSE) process.stdout.write(`    [stops.console.${msg.type()}] ${text}\n`);
          if (msg.type() === "error" && !isAllowed(text)) consoleErrors.push(text);
        });
        stopsPage.on("pageerror", (err) => consoleErrors.push(`stops pageerror: ${err.message}`));
        await stopsPage.setViewport({ width: 1440, height: 900 });
        await stopsPage.evaluateOnNewDocument((rows) => {
          window.__stopsRows = rows;
          window.__stopsPosts = [];
          // Idempotent: the same fixture rows whatever the server sent.
          window.__terminalInventoryTransform = () => JSON.parse(JSON.stringify(window.__stopsRows));
          // Never the focused tab: the main page keeps the server's focus state.
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
          const json = (status, payload) =>
            new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
          const originalFetch = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            const target = new URL(raw, window.location.href);
            const method = String(init?.method || "GET").toUpperCase();
            if (target.pathname === "/api/usage") return Promise.resolve(json(200, { codex: {}, claude: {} }));
            if (target.pathname === "/api/terminals" && method === "GET") {
              return Promise.resolve(json(200, { terminals: window.__stopsRows }));
            }
            if (target.pathname === "/api/agents/continue-stopped") {
              let body = null;
              try {
                body = JSON.parse(init?.body);
              } catch {
                /* not JSON */
              }
              const post = { method, type: new Headers(init?.headers || {}).get("content-type") || "", body };
              window.__stopsPosts.push(post);
              return new Promise((resolve) => {
                post.answer = (status, payload) => resolve(json(status, payload));
              });
            }
            return originalFetch(input, init);
          };
        }, fixtureRows);
        await stopsPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await stopsPage.waitForFunction(
          () => document.querySelector("#agentStopsWidget")?.hidden === false &&
            document.querySelector("#agentStopsCount")?.textContent === "2",
          { timeout: 8000 },
        );
        // Another delivery of the same rows must stay quiet too (a poll on an
        // older server; the seam's reapply on a pushed inventory).
        await new Promise((resolve) => setTimeout(resolve, 1700));
        await stopsPage.evaluate(() => window.__reapplyTerminalInventory?.());
        const r = await stopsPage.evaluate(async (later) => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const waitFor = async (fn, ms = 4000) => {
            const deadline = Date.now() + ms;
            while (Date.now() < deadline) {
              const value = fn();
              if (value) return value;
              await sleep(25);
            }
            return fn();
          };
          const { updateTerminalInventory } = await import("/js/terminals.js");
          // Deliver the rows now through the probe-mode seam (the transform
          // re-runs over the last server inventory); without it (an older
          // server, before 5.18) directly, and the 1.5s poll answers the same.
          const seam = typeof window.__reapplyTerminalInventory === "function";
          const deliver = (rows) => {
            window.__stopsRows = rows;
            if (seam) window.__reapplyTerminalInventory();
            else updateTerminalInventory(JSON.parse(JSON.stringify(rows)));
          };
          const liveToasts = () =>
            [...document.querySelectorAll(".toast-agent-stop")].filter(
              (el) => !el.classList.contains("dismissing"),
            );
          const coalesced = () => liveToasts().filter((el) => /^Claude stopped in /.test(el.querySelector(".toast-title")?.textContent || ""));
          const rowIds = () => [...document.querySelectorAll("#agentStopsDropdown .agent-stops-row")].map((el) => el.dataset.terminalId);
          const rowOf = (id) => document.querySelector(`#agentStopsDropdown .agent-stops-row[data-terminal-id="${id}"]`);
          const setOpen = async (open) => {
            if (!document.querySelector("#agentStopsDropdown").hidden !== open) {
              document.querySelector("#agentStopsToggle").click();
              await sleep(50);
            }
          };
          const out = { seam, baselineToasts: liveToasts().length };
          await setOpen(true);
          out.baselineRows = rowIds();
          out.baselineAllLabel = document.querySelector("[data-agent-stops-continue-all]")?.textContent || "";
          out.limitHasNoButton = !rowOf("stop-limit")?.querySelector("[data-agent-stops-continue]");
          await setOpen(false);

          // A NEW stop after the baseline: one toast; a second one updates it in place.
          const rows = window.__stopsRows.map((t) => ({ ...t }));
          const at = (id) => rows.find((t) => t.id === id);
          at("stop-gateway").activity = { state: "finished", kind: "claude", updatedAt: later.gateway.at, pulseUntil: null, stop: later.gateway };
          deliver(rows);
          await waitFor(() => coalesced().length === 1);
          const first = coalesced()[0];
          out.firstToast = {
            count: coalesced().length,
            title: first?.querySelector(".toast-title")?.textContent || "",
            body: first?.querySelector(".toast-body")?.textContent || "",
            actions: [...(first?.querySelectorAll(".toast-action") || [])].map((b) => b.textContent),
          };
          at("stop-net").activity = { state: "finished", kind: "claude", updatedAt: later.network.at, pulseUntil: null, stop: later.network };
          deliver(rows);
          await waitFor(() => /4 sessions/.test(coalesced()[0]?.querySelector(".toast-title")?.textContent || ""));
          out.secondToast = {
            count: coalesced().length,
            sameElement: coalesced()[0] === first,
            title: coalesced()[0]?.querySelector(".toast-title")?.textContent || "",
          };

          // Continue all from the dropdown: exactly the continuable rows shown.
          await setOpen(true);
          document.querySelector("[data-agent-stops-continue-all]").click();
          await waitFor(() => window.__stopsPosts.length === 1);
          const post = window.__stopsPosts[0];
          out.post = { method: post?.method, type: post?.type, items: post?.body?.items };
          out.pendingRows = [...document.querySelectorAll("#agentStopsDropdown .agent-stops-row.is-pending")].map((el) => el.dataset.terminalId).sort();
          out.allDisabledWhilePending = document.querySelector("[data-agent-stops-continue-all]")?.disabled === true;
          post.answer(200, {
            ok: true,
            results: [
              { terminalId: "stop-gateway", result: "continued" },
              { terminalId: "stop-net", result: "continued" },
              { terminalId: "stop-sleep", result: "draft" },
            ],
          });
          await waitFor(() => rowIds().length === 2 && /has a draft/.test(rowOf("stop-sleep")?.textContent || ""));
          out.afterRows = rowIds().sort();
          out.draftNote = rowOf("stop-sleep")?.querySelector(".agent-stops-note")?.textContent || "";
          out.afterCount = document.querySelector("#agentStopsCount")?.textContent;
          out.summaryToast = liveToasts()
            .map((el) => el.querySelector(".toast-title")?.textContent || "")
            .find((title) => /^Continued /.test(title)) || "";
          out.coalescedAfter = coalesced()[0]?.querySelector(".toast-title")?.textContent || "";

          // A per-row Continue against an older server (404): the row comes back.
          rowOf("stop-sleep")?.querySelector("[data-agent-stops-continue]")?.click();
          await waitFor(() => window.__stopsPosts.length === 2);
          out.rowPostItems = window.__stopsPosts[1]?.body?.items;
          window.__stopsPosts[1]?.answer(404, { error: "Not found" });
          await waitFor(() => liveToasts().some((el) => /Couldn't continue/.test(el.textContent || "")));
          out.errorToast = liveToasts().some((el) => /Couldn't continue/.test(el.textContent || ""));
          out.rowRestored = Boolean(rowOf("stop-sleep")) && !rowOf("stop-sleep").classList.contains("is-pending") &&
            !rowOf("stop-sleep").querySelector(".agent-stops-note") &&
            rowOf("stop-sleep").querySelector("[data-agent-stops-continue]")?.disabled === false;
          await setOpen(false);

          // Every summary back to an old server's shape (no `stop` key): nothing shows.
          deliver(rows.map((t) => ({ ...t, activity: { state: "finished", kind: "claude", updatedAt: t.activity.updatedAt, pulseUntil: null } })));
          await waitFor(() => document.querySelector("#agentStopsWidget").hidden && coalesced().length === 0);
          out.hiddenAtEnd = document.querySelector("#agentStopsWidget").hidden;
          out.toastGoneAtEnd = coalesced().length === 0;
          return out;
        }, { gateway: gatewayStop, network: networkStop });
        const items = (r.post?.items || []).map((item) => `${item.terminalId}@${item.stopAt}`).sort();
        const expectedItems = [
          `stop-gateway@${gatewayStop.at}`,
          `stop-net@${networkStop.at}`,
          `stop-sleep@${sleepStop.at}`,
        ].sort();
        const ok =
          mainHidden &&
          r.seam === true &&
          r.baselineToasts === 0 &&
          JSON.stringify(r.baselineRows) === JSON.stringify(["stop-limit", "stop-sleep"]) &&
          r.baselineAllLabel === "Continue all (1)" &&
          r.limitHasNoButton &&
          r.firstToast.count === 1 &&
          r.firstToast.title === "Claude stopped in 3 sessions" &&
          /Computer slept · 1/.test(r.firstToast.body) &&
          JSON.stringify(r.firstToast.actions) === JSON.stringify(["Continue all", "Show"]) &&
          r.secondToast.count === 1 &&
          r.secondToast.sameElement &&
          r.secondToast.title === "Claude stopped in 4 sessions" &&
          r.post.method === "POST" &&
          r.post.type.startsWith("application/json") &&
          JSON.stringify(items) === JSON.stringify(expectedItems) &&
          JSON.stringify(r.pendingRows) === JSON.stringify(["stop-gateway", "stop-net", "stop-sleep"]) &&
          r.allDisabledWhilePending &&
          JSON.stringify(r.afterRows) === JSON.stringify(["stop-limit", "stop-sleep"]) &&
          r.draftNote === "has a draft — not sent" &&
          r.afterCount === "2" &&
          r.summaryToast === "Continued 2 · 1 skipped" &&
          r.coalescedAfter === "Claude stopped in 2 sessions" &&
          JSON.stringify(r.rowPostItems) === JSON.stringify([{ terminalId: "stop-sleep", stopAt: sleepStop.at }]) &&
          r.errorToast &&
          r.rowRestored &&
          r.hiddenAtEnd &&
          r.toastGoneAtEnd;
        record(stopsCheck, ok, JSON.stringify({ mainHidden, ...r }));
      } catch (e) {
        record(stopsCheck, false, e.message);
      } finally {
        await stopsContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // G7 — the instance pill (core/instance-badge.js, phase 1 increment 1.3).
    // The pure model over primary / dev (env) / dev (inferred) / dev (an
    // invalid MODE) / probe / an older server's config (no `instance`), its
    // "what is off" line read from features.leakSweep (an inferred or invalid
    // dev on the default state dir keeps the sweep: config.js
    // leakSweepDefault); then
    // the rendered pill: hidden on this page (its server is a probe), and on a
    // fixture page in its OWN browser context whose /api/config answers the
    // real body with a dev `instance`, shown in .top-bar-right as
    // `dev :<port>` with the model's title, at its neighbour chip's height and
    // centre line, left of the chips.
    {
      const offLine = "Off by default on a dev instance: live Slack, the leak sweep and the Restart button.";
      const offNoSweep = "Off by default on a dev instance: live Slack and the Restart button.";
      const sweepRuns = `${offNoSweep} The leak sweep runs here.`;
      const fixLine = "If this is your main server, set SCRIPTORIUM_MODE=primary in its service env " +
        "(the launchd plist or the shell, never .env.local).";
      const pillTitle = (first, off = offLine) => [first, off, fixLine].join("\n");

      const modelCheck =
        "instance pill model: dev only (dev :<port>, isolated when inferred), the sweep listed from features; " +
        "none for primary, probe or an old server";
      try {
        const r = await page.evaluate(async () => {
          const { instanceBadgeModel } = await import("/js/core/instance-badge.js");
          // features.leakSweep as /api/config serves it; `null` = no features.
          const of = (instance, port = "4123", leakSweep = false) =>
            instanceBadgeModel({
              bootId: "b",
              ...(instance === undefined ? {} : { instance }),
              ...(leakSweep === null ? {} : { features: { leakSweep } }),
            }, { port });
          return {
            primary: of({ mode: "primary", source: "inferred", reason: "SCRIPTORIUM_MODE unset, not a linked git worktree" }),
            primaryEnv: of({ mode: "primary", source: "env", reason: "SCRIPTORIUM_MODE=primary" }),
            devEnv: of({ mode: "dev", source: "env", reason: "SCRIPTORIUM_MODE=dev" }),
            devInferred: of({ mode: "dev", source: "inferred", reason: "SCRIPTORIUM_MODE unset, the state dir is not the default and port 4123 is not 3777" }),
            // MODE unset on the default state dir off :3777: dev, but its sweep runs.
            devInferredDefaultDir: of({ mode: "dev", source: "inferred", reason: "SCRIPTORIUM_MODE unset, port 4123 is not 3777" }, "4123", true),
            // A typo on the owner's arm: dev, its sweep keeps the default-dir arm.
            devInvalid: of({ mode: "dev", source: "invalid", reason: "SCRIPTORIUM_MODE is not primary, dev or probe" }, "3777", true),
            devNoFeatures: of({ mode: "dev", source: "env", reason: "SCRIPTORIUM_MODE=dev" }, "4123", null),
            devNoPort: of({ mode: "dev", source: "env", reason: "SCRIPTORIUM_MODE=dev" }, ""),
            devNoReason: of({ mode: "dev", source: "env" }),
            probe: of({ mode: "probe", source: "env", reason: "SCRIPTORIUM_MODE=probe" }),
            missing: of(undefined),
            notAnObject: of("dev"),
            noConfig: instanceBadgeModel(null, { port: "4123" }),
          };
        });
        const ok =
          r.primary === null &&
          r.primaryEnv === null &&
          r.probe === null &&
          r.missing === null &&
          r.notAnObject === null &&
          r.noConfig === null &&
          r.devEnv?.text === "dev :4123" &&
          r.devEnv.title === pillTitle("Dev instance: SCRIPTORIUM_MODE=dev.") &&
          r.devInferred?.text === "isolated" &&
          r.devInferred.title === pillTitle(
            "Isolated instance: SCRIPTORIUM_MODE unset, the state dir is not the default and port 4123 is not 3777.") &&
          r.devInferredDefaultDir?.text === "isolated" &&
          r.devInferredDefaultDir.title === pillTitle("Isolated instance: SCRIPTORIUM_MODE unset, port 4123 is not 3777.", sweepRuns) &&
          r.devInvalid?.text === "dev :3777" &&
          r.devInvalid.title === pillTitle("Dev instance: SCRIPTORIUM_MODE is not primary, dev or probe.", sweepRuns) &&
          r.devNoFeatures?.title === pillTitle("Dev instance: SCRIPTORIUM_MODE=dev.", offNoSweep) &&
          r.devNoPort?.text === "dev" &&
          r.devNoReason?.title === pillTitle("Dev instance.");
        record(modelCheck, ok, JSON.stringify(r));
      } catch (e) {
        record(modelCheck, false, e.message);
      }

      const pillCheck =
        "instance pill: hidden on a probe server's page; a dev config shows `dev :<port>` in the top bar like its chips";
      let pillContext = null;
      try {
        const main = await page.evaluate(async () => {
          const { workspaceSlice } = await import("/js/core/state.js");
          const el = document.querySelector("#instanceBadge");
          return {
            mode: workspaceSlice.get().config?.instance?.mode ?? null,
            inTopBar: Boolean(el?.parentElement?.matches(".top-bar-right")),
            hidden: el?.hidden === true,
            text: el?.textContent ?? null,
            title: el?.getAttribute("title") ?? null,
          };
        });
        pillContext = await browser.createBrowserContext();
        const pillPage = await pillContext.newPage();
        const pillErrors = [];
        pillPage.on("console", (msg) => {
          const text = msg.text();
          if (VERBOSE) process.stdout.write(`    [pill.console.${msg.type()}] ${text}\n`);
          if (msg.type() === "error" && !isAllowed(text)) pillErrors.push(text);
        });
        pillPage.on("pageerror", (err) => pillErrors.push(`pageerror: ${err.message}`));
        await pillPage.setViewport({ width: 1440, height: 900 });
        await pillPage.evaluateOnNewDocument(() => {
          // Never the focused tab: the main page keeps the server's focus state.
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
          const json = (payload) =>
            new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            const target = new URL(raw, window.location.href);
            if (target.pathname === "/api/usage") return json({ codex: {}, claude: {} });
            const response = await originalFetch(input, init);
            if (target.pathname !== "/api/config" || !response.ok) return response;
            const body = await response.json();
            return json({
              ...body,
              features: { ...body.features, leakSweep: false },
              instance: { mode: "dev", source: "env", reason: "SCRIPTORIUM_MODE=dev" },
            });
          };
        });
        await pillPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await pillPage.waitForFunction(() => document.querySelector("#instanceBadge")?.hidden === false, {
          timeout: 8000,
        });
        const shown = await pillPage.evaluate(() => {
          const el = document.querySelector("#instanceBadge");
          const chip = document.querySelector("#gcalWidget");
          const rect = el.getBoundingClientRect();
          const chipRect = chip.getBoundingClientRect();
          const probe = document.createElement("span");
          probe.style.color = "var(--yellow)";
          document.body.append(probe);
          const yellow = getComputedStyle(probe).color;
          probe.remove();
          return {
            text: el.textContent,
            title: el.getAttribute("title"),
            inTopBar: Boolean(el.parentElement?.matches(".top-bar-right")),
            width: Math.round(rect.width),
            height: rect.height,
            chipHeight: chipRect.height,
            centreDelta: Math.abs(rect.top + rect.height / 2 - (chipRect.top + chipRect.height / 2)),
            leftOfChips: rect.right <= chipRect.left,
            fits: el.scrollWidth <= el.clientWidth,
            yellowText: getComputedStyle(el).color === yellow,
          };
        });
        const ok =
          main.mode === "probe" &&
          main.inTopBar &&
          main.hidden &&
          main.text === "" &&
          main.title === null &&
          shown.text === `dev :${port}` &&
          shown.title === pillTitle("Dev instance: SCRIPTORIUM_MODE=dev.") &&
          shown.inTopBar &&
          shown.width > 0 &&
          Math.abs(shown.height - shown.chipHeight) <= 1 &&
          shown.centreDelta <= 1 &&
          shown.leftOfChips &&
          shown.fits &&
          shown.yellowText &&
          pillErrors.length === 0;
        record(pillCheck, ok, JSON.stringify({ main, shown, pillErrors }));
      } catch (e) {
        record(pillCheck, false, e.message);
      } finally {
        await pillContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // The shared FE helpers (phase 4 increment 4.8): core/util.js holds the one
    // escapeHtml (null/undefined render as "", `&<>"'` escaped;
    // slack-message-text.js and the widgets import it) and the one timeAgo (the stops chip,
    // WhatsApp, requestTimeAgo).
    {
      const helpersCheck =
        'shared FE helpers: escapeHtml(null) === "" (and undefined), &<>"\' escaped; timeAgo/requestTimeAgo';
      try {
        const r = await page.evaluate(async () => {
          const { escapeHtml, timeAgo, requestTimeAgo } = await import("/js/core/util.js");
          const now = Date.now();
          return {
            nul: escapeHtml(null),
            undef: escapeHtml(undefined),
            zero: escapeHtml(0),
            all: escapeHtml(`<a href="x">'&`),
            nan: timeAgo(NaN),
            notNumber: timeAgo("5"),
            future: timeAgo(now + 60_000),
            minutes: timeAgo(now - 5 * 60_000 - 1000),
            hours: timeAgo(now - 3 * 3600_000 - 1000),
            days: timeAgo(now - 2 * 86400_000 - 1000),
            isoEmpty: requestTimeAgo(""),
            isoBad: requestTimeAgo("not a date"),
            iso: requestTimeAgo(new Date(now - 5 * 60_000 - 1000).toISOString()),
          };
        });
        const ok =
          r.nul === "" && r.undef === "" && r.zero === "0" &&
          r.all === "&lt;a href=&quot;x&quot;&gt;&#39;&amp;" &&
          r.nan === "" && r.notNumber === "" && r.future === "just now" &&
          r.minutes === "5m ago" && r.hours === "3h ago" && r.days === "2d ago" &&
          r.isoEmpty === "" && r.isoBad === "" && r.iso === "5m ago";
        record(helpersCheck, ok, JSON.stringify(r));
      } catch (e) {
        record(helpersCheck, false, e.message);
      }
    }

    // G8 — the requests console behind its flag (phase 0 increment 0.9), a
    // plugin since phase 3 increment 3.17. The pure gate (core/util.js
    // requestsConsoleEnabled): only an explicit features.requests:false turns
    // the console off, so a server older than the field keeps it. This page's
    // server runs the plugin (SCRIPTORIUM_REQUESTS=1): its toggle is mounted
    // in #topBarChips as the requests chip, the ship feed is the events
    // socket's `requests` topic (5.19: up, no EventSource) and `r` opens and
    // shuts the console; a page in its own browser context with a persisted
    // requestsOpen:true and /api/config without `eventsSocket` (an older
    // server) gets the console back once the plugin is active, its feed the
    // SSE stream. Then a page in its OWN browser context whose /api/config lists
    // the requests plugin off (client null) with features.requests:false, and
    // a persisted requestsOpen:true: the loader never fetches the client, so
    // there is no toggle, no `r` binding and no requests page, `r` is neither
    // consumed nor opens anything, the persisted flag is left as it was, and
    // no request to /api/requests* (fetch, EventSource or WebSocket),
    // /api/server/restart or /plugins/requests/* leaves the page.
    {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const consoleVisible = "(() => { const v = document.querySelector('#requestsView'); return v && !v.hidden && !v.classList.contains('hidden'); })()";

      const modelCheck =
        "requests flag model: only features.requests === false is off (no field, no features, no config: on)";
      try {
        const r = await page.evaluate(async () => {
          const { requestsConsoleEnabled } = await import("/js/core/util.js");
          return {
            off: requestsConsoleEnabled({ bootId: "b", features: { requests: false } }),
            on: requestsConsoleEnabled({ bootId: "b", features: { requests: true } }),
            noField: requestsConsoleEnabled({ bootId: "b", features: { leakSweep: false } }),
            noFeatures: requestsConsoleEnabled({ bootId: "b" }),
            nullConfig: requestsConsoleEnabled(null),
            noConfig: requestsConsoleEnabled(undefined),
          };
        });
        const ok = r.off === false && r.on === true && r.noField === true && r.noFeatures === true &&
          r.nullConfig === true && r.noConfig === true;
        record(modelCheck, ok, JSON.stringify(r));
      } catch (e) {
        record(modelCheck, false, e.message);
      }

      const onCheck =
        "requests console on (the plugin active): its toggle shows in #topBarChips as the requests chip, " +
        "the ship feed is the events socket's requests topic (up, offered, no EventSource), `r` opens and shuts it";
      try {
        await page.evaluate(() => window.__plugins.ready());
        await page.waitForFunction(async () => {
          const { requestsState } = await import("/plugins/requests/client/requests.js");
          return requestsState.topic?.up === true;
        }, { timeout: 5000 }).catch(() => {});
        const on = await page.evaluate(async () => {
          const { workspaceSlice } = await import("/js/core/state.js");
          const { requestsState } = await import("/plugins/requests/client/requests.js");
          const toggle = document.querySelector("#topBarChips > #requestsToggle");
          return {
            flag: workspaceSlice.get().config?.features?.requests ?? null,
            eventsSocket: workspaceSlice.get().config?.eventsSocket ?? null,
            chipOwner: toggle?.dataset.chipOwner ?? null,
            toggleShown: Boolean(toggle && !toggle.hidden && toggle.getBoundingClientRect().width > 0),
            topic: requestsState.topic ? { ...requestsState.topic } : null,
            stream: requestsState.events?.url ? new URL(requestsState.events.url).pathname : null,
          };
        });
        await bareCommand("r");
        const opened = await page.waitForFunction(consoleVisible, { timeout: 5000 }).then(() => true, () => false);
        await bareCommand("r");
        const shut = await page
          .waitForFunction("document.querySelector('#requestsView')?.hidden === true", { timeout: 5000 })
          .then(() => true, () => false);
        const ok = on.flag === true && on.eventsSocket === true && on.chipOwner === "requests" && on.toggleShown &&
          on.topic?.up === true && on.topic?.offered === true && on.stream === null && opened && shut;
        record(onCheck, ok, JSON.stringify({ ...on, opened, shut }));
      } catch (e) {
        record(onCheck, false, e.message);
      }
      // Never leave the console open for the checks below (H opens it itself).
      await page.evaluate(async () => {
        const { closeRequestsView, requestsState } = await import("/plugins/requests/client/requests.js");
        if (requestsState.open) closeRequestsView();
      }).catch(() => {});

      // boot()'s restore of an open console moved into the plugin's activate:
      // on this server a persisted requestsOpen opens the console (and its
      // ship stream) once the plugin is active.
      const restoreCheck =
        "requests console on, an older server (no eventsSocket): a persisted requestsOpen opens the console once the plugin is active " +
        "(toggle active, the feed the SSE stream: no topic)";
      let restoreContext = null;
      try {
        restoreContext = await browser.createBrowserContext();
        const restorePage = await restoreContext.newPage();
        const restoreErrors = [];
        restorePage.on("console", (msg) => {
          const text = msg.text();
          if (VERBOSE) process.stdout.write(`    [requests-restore.console.${msg.type()}] ${text}\n`);
          if (msg.type() === "error" && !isAllowed(text)) restoreErrors.push(text);
        });
        restorePage.on("pageerror", (err) => restoreErrors.push(`pageerror: ${err.message}`));
        await restorePage.setViewport({ width: 1440, height: 900 });
        await restorePage.evaluateOnNewDocument(() => {
          // Never the focused tab: the main page keeps the server's focus state.
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
          // A console left open last time (core/persistence.js restores it);
          // the top document only (an embedded frame may have no storage).
          if (window.top === window) {
            localStorage.setItem("report-viewer-state-v1", JSON.stringify({ requestsOpen: true }));
          }
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            const pathname = new URL(raw, window.location.href).pathname;
            if (pathname === "/api/usage") {
              return new Response(JSON.stringify({ codex: {}, claude: {} }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            const response = await originalFetch(input, init);
            if (pathname !== "/api/config" || !response.ok) return response;
            // An older server's config: no `eventsSocket` (5.18), so the
            // plugin keeps its SSE stream (5.19's fallback).
            const { eventsSocket: _dropped, ...body } = await response.json();
            return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
          };
        });
        await restorePage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await restorePage.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
        const plugins = await restorePage.evaluate(async () => (await window.__plugins.ready()).plugins);
        const opened = await restorePage.waitForFunction(consoleVisible, { timeout: 8000 }).then(() => true, () => false);
        const after = await restorePage.evaluate(async () => {
          const { workspaceSlice } = await import("/js/core/state.js");
          const { requestsState } = await import("/plugins/requests/client/requests.js");
          const toggle = document.querySelector("#topBarChips > #requestsToggle");
          return {
            flag: workspaceSlice.get().config?.features?.requests ?? null,
            consoleOpen: requestsState.open,
            toggleActive: Boolean(toggle && !toggle.hidden && toggle.classList.contains("active")),
            eventsSocket: workspaceSlice.get().config?.eventsSocket ?? null,
            topic: requestsState.topic,
            stream: requestsState.events?.url ? new URL(requestsState.events.url).pathname : null,
          };
        });
        const ok = plugins.some((p) => p.id === "requests" && p.state === "active") && opened &&
          after.flag === true && after.consoleOpen === true && after.toggleActive && after.eventsSocket === null &&
          after.topic === null && after.stream === "/api/requests/events" && restoreErrors.length === 0;
        record(restoreCheck, ok, JSON.stringify({ plugins, opened, after, restoreErrors }));
      } catch (e) {
        record(restoreCheck, false, e.message);
      } finally {
        await restoreContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }

      // A page that opens after boot handed off to the plugins (a deep link
      // resolving, a key) wins over the restore the plugin's activate does
      // later, as it would have closed the console boot restored: the client
      // module is held until a top-level-view:open fires, then the console
      // stays shut and the persisted flag is cleared (core/state.js
      // viewOpenedSinceBoot).
      const handoffCheck =
        "requests console on: a page opened before the plugin activates wins over the restore (console shut, requestsOpen cleared)";
      let handoffContext = null;
      try {
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        handoffContext = await browser.createBrowserContext();
        const handoffPage = await handoffContext.newPage();
        const handoffErrors = [];
        handoffPage.on("pageerror", (err) => handoffErrors.push(`pageerror: ${err.message}`));
        await handoffPage.setViewport({ width: 1440, height: 900 });
        await handoffPage.evaluateOnNewDocument(() => {
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
          if (window.top === window) {
            localStorage.setItem("report-viewer-state-v1", JSON.stringify({ requestsOpen: true }));
          }
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            if (new URL(raw, window.location.href).pathname === "/api/usage") {
              return new Response(JSON.stringify({ codex: {}, claude: {} }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return originalFetch(input, init);
          };
        });
        await handoffPage.setRequestInterception(true);
        let held = null;
        handoffPage.on("request", (request) => {
          if (!held && new URL(request.url()).pathname === "/plugins/requests/client/index.js") {
            held = request;
            return;
          }
          request.continue().catch(() => {});
        });
        await handoffPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        const deadline = Date.now() + 8000;
        while (!held && Date.now() < deadline) await pause(25);
        const wasHeld = Boolean(held);
        await handoffPage.evaluate(() => {
          window.dispatchEvent(new CustomEvent("top-level-view:open", { detail: { view: "workspace" } }));
        });
        await held?.continue().catch(() => {});
        const plugins = await handoffPage.evaluate(async () => (await window.__plugins.ready()).plugins);
        await pause(400); // past saveStateSoon's debounce
        const after = await handoffPage.evaluate(async () => {
          const { overlaysSlice } = await import("/js/core/state.js");
          const { requestsState } = await import("/plugins/requests/client/requests.js");
          let saved = null;
          try {
            saved = JSON.parse(localStorage.getItem("report-viewer-state-v1") || "null")?.requestsOpen ?? null;
          } catch {}
          return {
            handedOff: overlaysSlice.get().viewOpenedSinceBoot,
            consoleOpen: requestsState.open,
            viewHidden: document.querySelector("#requestsView")?.hidden ?? null,
            flag: overlaysSlice.get().requestsOpen,
            saved,
          };
        });
        const ok = wasHeld && plugins.some((p) => p.id === "requests" && p.state === "active") && after.handedOff === true &&
          after.consoleOpen === false && after.viewHidden === true && after.flag === false && after.saved === false &&
          handoffErrors.length === 0;
        record(handoffCheck, ok, JSON.stringify({ wasHeld, plugins, after, handoffErrors }));
      } catch (e) {
        record(handoffCheck, false, e.message);
      } finally {
        await handoffContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }

      const offCheck =
        "requests plugin off (listed off, client null; features.requests false): with requestsOpen persisted, no toggle, " +
        "no `r` binding and no requests page; `r` is not consumed and opens nothing, the persisted flag is kept, " +
        "and no /api/requests*, restart or /plugins/requests/* request or socket leaves the page";
      let offContext = null;
      try {
        offContext = await browser.createBrowserContext();
        const offPage = await offContext.newPage();
        const offErrors = [];
        offPage.on("console", (msg) => {
          const text = msg.text();
          if (VERBOSE) process.stdout.write(`    [requests-off.console.${msg.type()}] ${text}\n`);
          if (msg.type() === "error" && !isAllowed(text)) offErrors.push(text);
        });
        offPage.on("pageerror", (err) => offErrors.push(`pageerror: ${err.message}`));
        // What left the page: every HTTP request (fetch, EventSource and the
        // loader's module and stylesheet loads alike) and every WebSocket the
        // page opened, read off the network, not the app.
        const sent = [];
        offPage.on("request", (request) => {
          const target = new URL(request.url());
          if (target.origin === url) sent.push(target.pathname);
        });
        const sockets = [];
        const cdp = await offPage.createCDPSession();
        await cdp.send("Network.enable");
        cdp.on("Network.webSocketCreated", ({ url: wsUrl }) => sockets.push(new URL(wsUrl).pathname));
        await offPage.setViewport({ width: 1440, height: 900 });
        await offPage.evaluateOnNewDocument(() => {
          // Never the focused tab: the main page keeps the server's focus state.
          Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
          // A console left open last time (core/persistence.js restores it);
          // the top document only (an embedded frame may have no storage).
          if (window.top === window) {
            localStorage.setItem("report-viewer-state-v1", JSON.stringify({ requestsOpen: true }));
          }
          const json = (payload) =>
            new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            const target = new URL(raw, window.location.href);
            if (target.pathname === "/api/usage") return json({ codex: {}, claude: {} });
            const response = await originalFetch(input, init);
            if (target.pathname !== "/api/config" || !response.ok) return response;
            const body = await response.json();
            const plugins = (body.plugins || []).map((entry) =>
              (entry.id === "requests" ? { ...entry, state: "off", client: null } : entry));
            return json({ ...body, plugins, features: { ...body.features, requests: false } });
          };
        });
        await offPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await offPage.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
        const ready = await offPage.evaluate(async () => {
          const status = await window.__plugins.ready();
          return { ready: status.ready, plugins: status.plugins };
        });
        // The settle lets anything boot or the loader started reach the
        // network log.
        await sleep(800);
        const readOff = () =>
          offPage.evaluate(async () => {
            const { workspaceSlice, overlaysSlice } = await import("/js/core/state.js");
            const { pluginHost } = await import("/js/core/plugin-host.js");
            let stored = null;
            try {
              stored = JSON.parse(localStorage.getItem("report-viewer-state-v1") || "null")?.requestsOpen ?? null;
            } catch {
              stored = "unreadable";
            }
            return {
              flag: workspaceSlice.get().config?.features?.requests ?? null,
              listed: workspaceSlice.get().config?.plugins?.find((p) => p.id === "requests")?.state ?? null,
              toggle: Boolean(document.querySelector("#requestsToggle")),
              rKey: pluginHost.keys.match("r")?.owner ?? null,
              pages: pluginHost.pages.list().map((p) => p.id).filter((id) => id === "requests" || id === "requests-search"),
              viewHidden: document.querySelector("#requestsView")?.hidden === true,
              searchHidden: document.querySelector("#requestsSearchOverlay")?.hidden === true,
              persistedOpen: overlaysSlice.get().requestsOpen,
              storedOpen: stored,
            };
          });
        const atBoot = await readOff();
        // `r` from the keyboard sink: unbound, so the command table declines
        // it (its default not prevented) and nothing opens. The event is held
        // from the capture phase and read once dispatch is over.
        await offPage.bringToFront();
        await offPage.evaluate(() => {
          window.__requestsOffKeys = [];
          window.addEventListener("keydown", (event) => {
            if (event.key === "r") window.__requestsOffKeys.push({ event, target: event.target?.id || "" });
          }, true);
          const a = document.activeElement;
          if (a && a.blur && a !== document.querySelector("#keyboardSink")) a.blur();
          document.querySelector("#keyboardSink")?.focus();
        });
        await offPage.keyboard.press("r");
        await sleep(600);
        const afterR = await readOff();
        const keys = await offPage.evaluate(() =>
          window.__requestsOffKeys.map(({ event, target }) => ({ prevented: event.defaultPrevented, target })));
        const requestsTraffic = sent.filter((p) =>
          p.startsWith("/api/requests") || p === "/api/server/restart" || p.startsWith("/plugins/requests/"));
        const requestsSockets = sockets.filter((p) => p.startsWith("/api/requests"));
        const absent = (s) =>
          s.flag === false && s.listed === "off" && !s.toggle && s.rKey === null && s.pages.length === 0 &&
          s.viewHidden && s.searchHidden && s.persistedOpen === true && s.storedOpen === true;
        const ok =
          ready.ready === true &&
          !ready.plugins.some((p) => p.id === "requests") &&
          absent(atBoot) &&
          absent(afterR) &&
          keys.length === 1 && keys[0].prevented === false && keys[0].target === "keyboardSink" &&
          requestsTraffic.length === 0 &&
          requestsSockets.length === 0 &&
          // The log is live: the page's own config read and sockets are in it.
          sent.includes("/api/config") &&
          sockets.length > 0 &&
          offErrors.length === 0;
        record(offCheck, ok, JSON.stringify({ ready, atBoot, afterR, keys, requestsTraffic, requestsSockets, sockets, offErrors }));
      } catch (e) {
        record(offCheck, false, e.message);
      } finally {
        await offContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // H — requests console opens (H, H2 and H3 click the plugin's toggle:
    // it exists once the requests client activated)
    try {
      await page.evaluate(() => window.__plugins.ready());
      await page.click("#requestsToggle");
      await page.waitForFunction("(() => { const v = document.querySelector('#requestsView'); return v && !v.hidden && !v.classList.contains('hidden'); })()", { timeout: 5000 });
      record("requests console opens", true);
    } catch (e) {
      record("requests console opens", false, e.message);
    }

    // H2 — Tab moves between the two panes (list ⇄ detail), and back out of the
    // composer: with the composer owning DOM focus, Tab is the only way to the
    // list, so it must run ahead of the "typing" gate in the key router.
    try {
      // The seeded request auto-selects, so the detail pane has a composer.
      await page.waitForSelector("#rqComposer", { timeout: 5000 });
      const paneState = () =>
        page.evaluate(() => ({
          list: document.querySelector("#requestsList").classList.contains("focused"),
          active: document.activeElement?.id || "",
        }));
      await page.keyboard.press("Tab");
      const first = await paneState(); // → left list
      await page.keyboard.press("Tab");
      const second = await paneState(); // → right pane's composer
      await page.keyboard.press("Tab");
      const third = await paneState(); // → back to the left list
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      const back = await paneState(); // Shift+Tab → composer again
      const ok =
        first.list &&
        !second.list &&
        second.active === "rqComposer" &&
        third.list &&
        !back.list &&
        back.active === "rqComposer";
      record(
        "requests: Tab switches between the list and detail panes",
        ok,
        JSON.stringify({ first, second, third, back }),
      );
    } catch (e) {
      record("requests: Tab switches between the list and detail panes", false, e.message);
    }

    // H3 — the requests search overlay (createSearchOverlay):
    // open it, type a query, ArrowDown, Enter picks a result and closes.
    try {
      await page.evaluate(async () => {
        const m = await import("/plugins/requests/client/requests.js");
        m.showRequestsSearch();
      });
      await page.waitForFunction("!document.querySelector('#requestsSearchOverlay')?.hidden", {
        timeout: 3000,
      });
      await page.type("#requestsSearchInput", "seeded");
      await page.waitForFunction(
        "document.querySelectorAll('#requestsSearchResults .search-result').length > 0",
        { timeout: 3000 },
      );
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      const closed = await page
        .waitForFunction("document.querySelector('#requestsSearchOverlay')?.hidden === true", {
          timeout: 3000,
        })
        .then(() => true)
        .catch(() => false);
      record("requests: ,-search opens, ArrowDown+Enter picks a result and closes", closed);
    } catch (e) {
      record("requests: ,-search opens, ArrowDown+Enter picks a result and closes", false, e.message);
      await page
        .evaluate(() => {
          const overlay = document.querySelector("#requestsSearchOverlay");
          if (overlay) overlay.hidden = true;
        })
        .catch(() => {});
    }
    await page.click("#requestsToggle").catch(() => {});

    // I — window.__workspaces command round-trip (create + add-item)
    try {
      const out = await page.evaluate(async () => {
        const before = window.__workspaces.list().length;
        const created = await window.__workspaces.create({ name: "smoke ws" });
        const id = created && (created.id || (created.workspace && created.workspace.id));
        if (!id) return { ok: false, why: "no id from create()", created };
        await window.__workspaces.addItem(id, { type: "iframe", ref: { url: "about:blank" }, title: "smoke" });
        // give the delta a beat to land
        await new Promise((r) => setTimeout(r, 400));
        const list = window.__workspaces.list();
        const ws = list.find((w) => w.id === id);
        return { ok: !!ws && (ws.items || []).length > 0, before, after: list.length, items: ws ? (ws.items || []).length : -1 };
      });
      record("window.__workspaces create + addItem round-trip", out.ok, JSON.stringify(out));
    } catch (e) {
      record("window.__workspaces create + addItem round-trip", false, e.message);
    }

    // I1 — an inline workspace rename must accept spaces. The title input is
    // nested inside the tab <button>; Chrome's default Space-keyup activation
    // used to synthesize a click on that button, discard the edit, and send the
    // remaining letters through the global vim/command router. Use real keyboard
    // events so the browser's button activation behavior is part of the check.
    try {
      await page.evaluate(() => {
        const el = document.querySelector("#tabs .tab.active .tab-name");
        el?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await page.waitForFunction(
        "document.activeElement?.matches('#tabs .tab.active .workspace-title-input')",
        { timeout: 4000 },
      );
      await page.keyboard.type("Rename");
      await page.keyboard.press("Space");
      const spaceKept = await page.evaluate(
        () =>
          document.activeElement?.matches("#tabs .tab.active .workspace-title-input") &&
          document.activeElement.value === "Rename ",
      );
      if (!spaceKept) throw new Error("Space activated the workspace button and ended the edit");
      await page.keyboard.type("Works");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "window.__workspaces.list().some((w) => w.name === 'Rename Works')",
        { timeout: 5000 },
      );
      record("inline workspace rename accepts spaces", true);
    } catch (e) {
      record("inline workspace rename accepts spaces", false, e.message);
      await page.keyboard.press("Escape").catch(() => {});
    }

    // I2 — deleting a workspace removes it from the projection (delete command +
    // removed-delta). Targets the last workspace so the seeded one stays put.
    try {
      const out = await page.evaluate(async () => {
        const list = window.__workspaces.list();
        const victim = list[list.length - 1];
        if (!victim) return { ok: false, why: "no workspace to delete" };
        const before = list.length;
        await window.__workspaces.remove(victim.id);
        await new Promise((r) => setTimeout(r, 400));
        const after = window.__workspaces.list();
        return { ok: after.length === before - 1 && !after.some((w) => w.id === victim.id), before, after: after.length };
      });
      record("workspace delete leaves the projection", out.ok, JSON.stringify(out));
    } catch (e) {
      record("workspace delete leaves the projection", false, e.message);
    }

    // J — the "+" tab creates a server workspace, activates it, AND auto-opens
    // the config popup (exercises createServerWorkspace + the workspace:created
    // hook). Dismiss the popup afterward so it doesn't own the keyboard / cover
    // the tab strip for the K/L tests below.
    try {
      const before = await page.$$eval("#tabs .tab[data-workspace-key]", (e) => e.length);
      await page.click("#tabs .workspace-new-tab");
      await page.waitForFunction(
        `document.querySelectorAll('#tabs .tab[data-workspace-key]').length === ${before + 1} && !!document.querySelector('#tabs .tab.active[data-workspace-key]')`,
        { timeout: 5000 },
      );
      const popupOpened = await page
        .waitForFunction("!document.querySelector('#workspaceConfig').hidden", { timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      record("'+' creates + activates a workspace + auto-opens config", popupOpened, `tabs ${before}→${before + 1}`);
      // The request: opening settings must put the cursor on the title field. The
      // auto-open path is the most contended (create → sync → openWorkspace all
      // touch focus), so a background focusWorkspace()/keyboardSink.focus() must
      // not win the race. Assert the title holds focus AND survives a re-render.
      await new Promise((r) => setTimeout(r, 300));
      let autoOpenFocus = await page.evaluate(() => document.activeElement?.id || "(none)");
      // Simulate a focus steal (what a background render / focusWorkspace does),
      // then confirm the modal pulls the cursor back to the title.
      await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
      await new Promise((r) => setTimeout(r, 100));
      const afterSteal = await page.evaluate(() => document.activeElement?.id || "(none)");
      record("auto-open puts + keeps the cursor on the title field", autoOpenFocus === "workspaceConfigName" && afterSteal === "workspaceConfigName", `open=#${autoOpenFocus} afterSteal=#${afterSteal}`);
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 3000 });
    } catch (e) {
      record("'+' creates + activates a workspace + auto-opens config", false, e.message);
    }

    // K — the tab close button HIDES the active workspace (hideWorkspace): it
    // leaves the tab strip but MUST stay in the store (we never delete a space).
    try {
      const before = await page.$$eval("#tabs .tab[data-workspace-key]", (e) => e.length);
      const key = await page.$eval("#tabs .tab.active", (e) => e.dataset.workspaceKey);
      const storeBefore = await page.evaluate(() => window.__workspaces.list().length);
      await page.click("#tabs .tab.active .tab-close");
      await page.waitForFunction(
        `document.querySelectorAll('#tabs .tab[data-workspace-key]').length === ${before - 1}`,
        { timeout: 5000 },
      );
      const survived = await page.evaluate(
        (k) => window.__workspaces.list().some((w) => w.id === k),
        key,
      );
      const storeAfter = await page.evaluate(() => window.__workspaces.list().length);
      if (!survived || storeAfter !== storeBefore) {
        throw new Error(`workspace was deleted, not hidden (store ${storeBefore}→${storeAfter})`);
      }
      record("tab × hides the workspace, keeps it in the store", true, `tabs ${before}→${before - 1}, store ${storeBefore} kept`);
    } catch (e) {
      record("tab × hides the workspace, keeps it in the store", false, e.message);
    }

    // L — ,t opens the embedded browser: a blank tab with an editable, empty
    // address bar; typing a URL + Enter points the active frame at it; the X
    // button closes the overlay.
    try {
      // In-page click: queries + clicks in one frame, dodging the #tabs re-render
      // detach race that a two-step page.click() hits.
      const clickIn = (sel) => page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return false;
        el.click();
        return true;
      }, sel);

      // A fresh workspace via the "+" tab (its identity doesn't matter — ,t opens
      // a blank tab regardless).
      await page.waitForFunction("!!document.querySelector('#tabs .workspace-new-tab')", { timeout: 5000 });
      const seededKey = await page.evaluate(() =>
        document.querySelector("#tabs .tab.active[data-workspace-key]")?.getAttribute("data-workspace-key") || null);
      await clickIn("#tabs .workspace-new-tab");
      await page.waitForFunction(
        `(() => {
          const t = document.querySelector('#tabs .tab.active[data-workspace-key]');
          return t && t.getAttribute('data-workspace-key') !== ${JSON.stringify(seededKey)};
        })()`,
        { timeout: 5000 },
      );
      // The new workspace auto-opens the config popup; dismiss it so it doesn't
      // own the keyboard for the bare 't' browser command below.
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 3000 });
      await bareCommand("t");
      await page.waitForFunction("(() => { const o = document.querySelector('#toolFrameOverlay'); return o && !o.hidden; })()", { timeout: 5000 });

      const opened = await page.evaluate(() => {
        const input = document.querySelector("#toolFrameAddressInput");
        const frame = document.querySelector("#toolFrameHost .tool-frame");
        const tab = document.querySelector("#toolFrameTabs .tool-frame-tab.active .tool-frame-tab-label");
        return {
          hasInput: !!input,
          addressEmpty: input ? input.value === "" : false,
          hasFrame: !!frame,
          tabLabel: tab ? tab.textContent : null,
        };
      });
      const okOpen = opened.hasInput && opened.addressEmpty && opened.hasFrame && opened.tabLabel === "New tab";
      record("'t' opens a blank browser tab with an empty address bar", okOpen, JSON.stringify(opened));

      // Address-bar navigation: a same-origin asset keeps it offline-safe. Set
      // the value in one shot (page.type is char-by-char and can DROP a
      // character under load, producing a wrong URL whose src never matches —
      // the other half of this test's flake), then Enter (the input's keydown
      // handler reads .value and navigates).
      const target = `${url}/css/tokens.css`;
      await page.focus("#toolFrameAddressInput");
      await page.evaluate((t) => {
        const el = document.querySelector("#toolFrameAddressInput");
        el.value = t;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }, target);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        `(() => { const f = document.querySelector('#toolFrameHost .tool-frame'); return f && f.src === ${JSON.stringify(target)}; })()`,
        { timeout: 5000 },
      );
      record("address bar navigates the active frame", true);

      // New-tab button opens another blank tab (tabs are supported).
      const tabsBefore = await page.$$eval("#toolFrameTabs .tool-frame-tab", (e) => e.length);
      await clickIn("#toolFrameNewTabButton");
      await page.waitForFunction(
        `document.querySelectorAll('#toolFrameTabs .tool-frame-tab').length === ${tabsBefore + 1}`,
        { timeout: 5000 },
      );
      record("new-tab button adds a browser tab", true, `tabs ${tabsBefore}→${tabsBefore + 1}`);

      // X closes the overlay.
      await clickIn("#toolFrameCloseButton");
      await page.waitForFunction("(() => { const o = document.querySelector('#toolFrameOverlay'); return o && o.hidden; })()", { timeout: 5000 });
      record("close button hides the browser overlay", true);
    } catch (e) {
      record("'t' embedded browser (open / navigate / tabs / close)", false, e.message);
    } finally {
      // A mid-test failure could leave the overlay open; it swallows all
      // keydowns/clicks, which would cascade into the pop-out + config tests
      // below. Guarantee it's closed regardless of how this test ended.
      await ensureToolFrameClosed();
    }

    // E4 — a popped-out window survives an UNRELATED workspace delta. Regression
    // for "popped window randomly closes": openWorkspace set workspaceSlice.activeWorkspaceKey
    // but never updated the shownWorkspaceKey sync guard, so a direct tab-click
    // switch left it stale and the very next workspaces:changed delta re-opened the
    // SAME workspace via syncServerWorkspaces -> openWorkspace -> clearWindowPopOut,
    // dismissing a pop-out the user had just made. Run last (it leaves the active
    // workspace changed); it cleans up its own probe workspaces.
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const popState = () => page.evaluate(() => ({
        popped: document.body.classList.contains("has-popped-window"),
        backdrop: !document.querySelector("#windowPopBackdrop")?.hidden,
        el: !!document.querySelector(".window-popped"),
      }));
      const clickTab = (k) => page.evaluate(
        (key) => { const t = document.querySelector(`#tabs .tab[data-workspace-key="${key}"]`); if (t) { t.click(); return true; } return false; },
        k,
      );

      // Two server workspaces, each with a file window so there's a poppable
      // window in each.
      const ids = await page.evaluate(async (absPath) => {
        const out = [];
        for (const name of ["pop A", "pop B"]) {
          const created = await window.__workspaces.create({ name });
          const id = created && (created.id || (created.workspace && created.workspace.id));
          if (id) { await window.__workspaces.addItem(id, { type: "file", ref: { path: absPath }, title: "f" }); out.push(id); }
        }
        return out;
      }, fileAbs);
      await sleep(500);

      // Switch A -> B via the tab strip (DIRECT openWorkspace; pre-fix this left
      // shownWorkspaceKey stale).
      await clickTab(ids[0]); await sleep(450);
      await clickTab(ids[1]); await sleep(550);

      // Guard the pop-out key's preconditions: an open browser overlay OR config
      // popup owns the keyboard (the global router returns early), which would
      // swallow the bare Enter below.
      await ensureToolFrameClosed();
      const cfgOpen = await page.evaluate(() => { const c = document.querySelector("#workspaceConfig"); return !!(c && !c.hidden); });
      if (cfgOpen) {
        await page.keyboard.press("Escape");
        await page.waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 3000 }).catch(() => {});
      }

      // Pop out the active window (the file window): bare Enter (window active,
      // not the workspace list — where Enter would instead open the workspace).
      await bareCommand("Enter"); await sleep(450);
      const afterPop = await popState();

      // Fire an UNRELATED delta: mutate the OTHER workspace (A), not the active one.
      await page.evaluate((k) => window.__workspaces.addItem(k, { type: "iframe", ref: { url: "about:blank" }, title: "d" }), ids[0]);
      await sleep(800);
      const afterDelta = await popState();

      const ok = afterPop.popped && afterPop.backdrop && afterPop.el &&
                 afterDelta.popped && afterDelta.backdrop && afterDelta.el;
      record("popped window survives an unrelated workspace delta", ok,
        `afterPop=${JSON.stringify(afterPop)} afterDelta=${JSON.stringify(afterDelta)}`);

      // Restore: un-pop (so the backdrop doesn't linger) + remove probe workspaces.
      if (afterDelta.popped) { await bareCommand("Enter"); await sleep(250); }
      await page.evaluate(async (rm) => { for (const id of rm) await window.__workspaces.remove(id); }, ids);
      await sleep(300);
    } catch (e) {
      record("popped window survives an unrelated workspace delta", false, e.message);
    }

    // E4b — closing a POPPED-OUT file window must just UN-POP it, NOT destroy the
    // window. Regression: the file-window close (X) fell straight through to
    // closeWindowRef (clearWindowPopOut + closeFileWindow) and removed the window
    // entirely; the terminal close button already guarded this (unpop-on-close)
    // but the file path did not, and layoutSlice.poppedWindow never carried a fileId to
    // match against. Self-contained (own workspace); cleans itself up.
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const popState = () => page.evaluate(() => ({
        popped: document.body.classList.contains("has-popped-window"),
        backdrop: !document.querySelector("#windowPopBackdrop")?.hidden,
        el: !!document.querySelector(".window-popped"),
        fileWindows: document.querySelectorAll(".file-window").length,
      }));
      const openWs = (k) => page.evaluate((key) => {
        const r = document.querySelector(`.workspace-row[data-workspace-key="${key}"]`);
        if (r) { r.click(); return true; } return false;
      }, k);

      const wsId = await page.evaluate(async (absPath) => {
        const created = await window.__workspaces.create({ name: "pop-close" });
        const id = created && (created.id || (created.workspace && created.workspace.id));
        if (id) await window.__workspaces.addItem(id, { type: "file", ref: { path: absPath }, title: "pc" });
        return id;
      }, fileAbs);
      await sleep(400);
      await openWs(wsId);
      await sleep(400);

      // Guard the pop-out key's preconditions (browser overlay / config popup).
      await ensureToolFrameClosed();
      const cfgOpen = await page.evaluate(() => { const c = document.querySelector("#workspaceConfig"); return !!(c && !c.hidden); });
      if (cfgOpen) {
        await page.keyboard.press("Escape");
        await page.waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 3000 }).catch(() => {});
      }

      const before = await popState();
      await bareCommand("Enter"); await sleep(450); // pop the active file window
      const afterPop = await popState();
      // Click the popped file window's own close (X) button.
      await page.evaluate(() => document.querySelector(".window-popped .window-close")?.click());
      await sleep(400);
      const afterClose = await popState();

      const ok = afterPop.popped && afterPop.el &&
                 !afterClose.popped && !afterClose.backdrop && !afterClose.el &&
                 afterClose.fileWindows === before.fileWindows;
      record("closing a popped file window un-pops it, keeps the window", ok,
        `before=${JSON.stringify(before)} afterPop=${JSON.stringify(afterPop)} afterClose=${JSON.stringify(afterClose)}`);

      // Cleanup.
      if (afterClose.popped) { await bareCommand("Enter"); await sleep(200); }
      await page.evaluate((id) => window.__workspaces.remove(id), wsId);
      await sleep(300);
    } catch (e) {
      record("closing a popped file window un-pops it, keeps the window", false, e.message);
    }

    // R — renaming a terminal must NOT reset a STACKED file window's scroll.
    // renderWindows re-appends stack elements (moving a scrollable node zeroes
    // its scrollTop AND fires a scroll event that deletes the saved position);
    // a terminal rename triggers renderWindows, so without scroll-transparency
    // every stacked markdown snaps to the top. Regression for the reported bug.
    let scrollRenameWsId = null; // removed on a failure too, never left open
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const tallAbs = path.join(tmp.files, "tall.md");
      const sampleAbs = path.join(tmp.files, "sample.md");
      // Open a workspace by its sidebar row: wait for the row (the create's
      // delta renders it), click, then wait until it is the open workspace. A
      // fixed sleep raced a loaded machine, and the terminal then joined
      // whichever workspace was open instead.
      const openWs = async (k) => {
        const row = (key, open) =>
          document.querySelector(`.workspace-row${open ? ".open-file" : ""}[data-workspace-key="${CSS.escape(key)}"]`);
        await page.waitForFunction(row, { timeout: 8000 }, k, false);
        await page.evaluate((key) => document.querySelector(`.workspace-row[data-workspace-key="${CSS.escape(key)}"]`).click(), k);
        await page.waitForFunction(row, { timeout: 8000 }, k, true);
      };
      const tallBodyTop = () =>
        page.evaluate(() => {
          const win = [...document.querySelectorAll(".file-window")].find(
            (w) => w.querySelector(".file-window-title")?.textContent === "tall.md",
          );
          return win?.querySelector(".file-window-body")?.scrollTop ?? null;
        });
      // Add sample.md FIRST (it becomes master) then tall.md (-> the stack), plus
      // a terminal, so tall.md is a STACKED, scrollable doc.
      const wsId = await page.evaluate(
        async ({ sampleAbs, tallAbs }) => {
          const created = await window.__workspaces.create({ name: "scroll-rename" });
          const id = created.id || created.workspace?.id;
          await window.__workspaces.addItem(id, { type: "file", ref: { path: sampleAbs }, title: "sample-master.md" });
          await window.__workspaces.addItem(id, { type: "file", ref: { path: tallAbs }, title: "tall.md" });
          return id;
        },
        { sampleAbs, tallAbs },
      );
      scrollRenameWsId = wsId;
      // Open it only once both file items reached the list: a later add-item
      // delta to the shown workspace promotes the newest file (tall.md) to master.
      await page.waitForFunction(
        (id) => (window.__workspaces.list().find((w) => w.id === id)?.items || []).filter((i) => i.type === "file").length === 2,
        { timeout: 8000 },
        wsId,
      );
      await openWs(wsId);
      // Its file windows render once its terminal fetch settles (renderWindows).
      await page.waitForFunction(
        "[...document.querySelectorAll('.file-window-title')].some((t) => t.textContent === 'tall.md')",
        { timeout: 8000 },
      );
      await sleep(300);
      await page.evaluate(() => document.querySelector("#addTerminalButton")?.click());
      await page.waitForFunction(
        "!!document.querySelector('.xterm') && [...document.querySelectorAll('.file-window-title')].some((t) => t.textContent === 'tall.md') && /ZTALL/.test(document.querySelector('#terminalWindows .file-window-body.file-window-markdown')?.innerText || '')",
        { timeout: 15000 },
      );
      const stacked = await page.evaluate(
        () => !!document.querySelector("#terminalWindows .file-window .file-window-title") &&
          [...document.querySelectorAll("#terminalWindows .file-window-title")].some((t) => t.textContent === "tall.md"),
      );
      const setTop = await page.evaluate(() => {
        const win = [...document.querySelectorAll(".file-window")].find(
          (w) => w.querySelector(".file-window-title")?.textContent === "tall.md",
        );
        const b = win?.querySelector(".file-window-body");
        if (!b) return null;
        b.scrollTop = 320;
        return b.scrollTop; // clamped read proves it's scrollable
      });
      await sleep(200);
      // The terminal item reaches the list with its delta, which can trail the
      // .xterm the wait above saw.
      const termItemHandle = await page.waitForFunction((id) => {
        const ws = window.__workspaces.list().find((w) => w.id === id);
        return (ws?.items || []).find((i) => i.type === "terminal" && i.ref?.terminalId)?.id || null;
      }, { timeout: 8000 }, wsId);
      const termItem = await termItemHandle.jsonValue();
      await page.evaluate(async ({ id, itemId }) => window.__workspaces.renameItem(id, itemId, "renamed-term"), {
        id: wsId,
        itemId: termItem,
      });
      await page.waitForFunction(
        "window.__workspaces.list().some((ws) => (ws.items||[]).some((i) => i.type === 'terminal' && i.title === 'renamed-term'))",
        { timeout: 6000 },
      );
      await sleep(250);
      const after = await tallBodyTop();
      const ok = stacked && setTop > 0 && after != null && Math.abs(after - setTop) <= 4;
      record("renaming a terminal preserves a stacked doc's scroll", ok, `stacked=${stacked} set=${setTop} after=${after}`);
      await page.evaluate(async (id) => window.__workspaces.remove(id), wsId);
      scrollRenameWsId = null;
      await sleep(300);
    } catch (e) {
      record("renaming a terminal preserves a stacked doc's scroll", false, e.message);
      if (scrollRenameWsId) await page.evaluate(async (id) => window.__workspaces.remove(id), scrollRenameWsId).catch(() => {});
    }

    // E5 — a doc's scroll position survives a workspace switch. Regression for
    // "switching workspaces moves doc to top": openWorkspace disposes the active
    // workspace's file views and recreates them on return, which re-rendered the
    // doc fresh at scrollTop 0. filewindow.js now caches scrollTop on dispose and
    // restores it after the body re-renders. Cleans up its own probe workspaces.
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const tallAbs = path.join(tmp.files, "tall.md");
      // Open a workspace by clicking its sidebar row (robust vs the tab-strip cap).
      const openWs = (k) => page.evaluate((key) => {
        const r = document.querySelector(`.workspace-row[data-workspace-key="${key}"]`);
        if (r) { r.click(); return true; }
        return false;
      }, k);
      const mdScrollTop = () => page.evaluate(() => {
        const b = document.querySelector(".file-window-body.file-window-markdown");
        return b ? b.scrollTop : null;
      });

      // Workspace A carries the tall doc; B is empty (switching to it disposes A's
      // file view).
      const sids = await page.evaluate(async (absPath) => {
        const out = [];
        for (const [name, withFile] of [["scroll A", true], ["scroll B", false]]) {
          const created = await window.__workspaces.create({ name });
          const id = created && (created.id || (created.workspace && created.workspace.id));
          if (id) { if (withFile) await window.__workspaces.addItem(id, { type: "file", ref: { path: absPath }, title: "tall.md" }); out.push(id); }
        }
        return out;
      }, tallAbs);
      await sleep(400);

      // Open A, wait for the tall doc, scroll it down.
      await openWs(sids[0]); await sleep(300);
      await page.waitForFunction(
        "(() => { const b = document.querySelector('.file-window-body.file-window-markdown'); return b && /ZTALL/.test(b.innerText); })()",
        { timeout: 8000 },
      );
      const setTop = await page.evaluate(() => {
        const b = document.querySelector(".file-window-body.file-window-markdown");
        b.scrollTop = 320;
        return b.scrollTop; // reads back clamped — proves the doc is actually scrollable
      });
      await sleep(200);

      // Switch A -> B (disposes A's view, saving its scrollTop) -> back to A
      // (recreates the view, restoring the position).
      await openWs(sids[1]); await sleep(400);
      await openWs(sids[0]); await sleep(300);
      await page.waitForFunction(
        "(() => { const b = document.querySelector('.file-window-body.file-window-markdown'); return b && /ZTALL/.test(b.innerText); })()",
        { timeout: 8000 },
      );
      const restored = await mdScrollTop();

      const ok = setTop > 0 && restored != null && Math.abs(restored - setTop) <= 4;
      record("doc scroll position survives a workspace switch", ok,
        `set=${setTop} restored=${restored}`);

      await page.evaluate(async (rm) => { for (const id of rm) await window.__workspaces.remove(id); }, sids);
      await sleep(300);
    } catch (e) {
      record("doc scroll position survives a workspace switch", false, e.message);
    }

    // M — workspace config popup (⚙️ / ,p). Runs last so its ~2s of interaction
    // never perturbs the timing-fragile leader-chord tests above. Opens against
    // whatever workspace is active, edits the name field (pre-filled), adds a
    // ticket (Linear blanked -> /api/linear/issue fail-opens with the parsed
    // identifier), toggles auto-open; the ticket + flag persist to the store;
    // Escape closes it.
    try {
      // Defensive: the config button is behind the browser overlay if one is
      // still open, so a leftover overlay would make this click a no-op.
      await ensureToolFrameClosed();
      await page.click("#workspaceConfigButton");
      await page.waitForFunction(
        "(() => { const m = document.querySelector('#workspaceConfig'); return m && !m.hidden; })()",
        { timeout: 5000 },
      );
      // ⚙️ button-open puts the cursor on the title, and Enter in the title
      // commits the name AND closes the popup (the request: "Enter should also
      // close the window if I'm typing"). Type a new name, press Enter, assert
      // the popup closed and the rename persisted.
      await new Promise((r) => setTimeout(r, 300));
      const btnOpenFocus = await page.evaluate(() => document.activeElement?.id || "(none)");
      const renamed = "Renamed via Enter";
      await page.evaluate((name) => {
        const el = document.querySelector("#workspaceConfigName");
        el.focus();
        el.value = name;
      }, renamed);
      await page.keyboard.press("Enter");
      const enterClosed = await page
        .waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      await new Promise((r) => setTimeout(r, 300)); // let the optimistic rename settle
      const renamePersisted = await page.evaluate(
        (name) => window.__workspaces.list().some((w) => w.name === name),
        renamed,
      );
      record(
        "⚙️ button-open focuses title; Enter commits the name + closes the popup",
        btnOpenFocus === "workspaceConfigName" && enterClosed && renamePersisted,
        JSON.stringify({ btnOpenFocus, enterClosed, renamePersisted }),
      );
      // The report-watcher plugin's toggle (phase 3 increment 3.13; this server
      // runs the plugin, REPORTS_DIR set): its client builds the "Auto-open
      // generated reports" row in the popup's boxless plugin slot, between the
      // tickets and the base dir, checked as the workspace's autoOpenReports,
      // and a click saves the flipped value. A page whose config lists the
      // plugin off never loads its client: no toggle, an empty slot. The
      // ticket-worktrees plugin's repo row (3.12) shares the slot: there on,
      // gone with that plugin off too.
      const autoOpenCheck = "auto-open toggle: the report-watcher plugin's row in the popup's plugin slot (tickets, toggle, base dir), " +
        "checked as the workspace, a click saves it, beside the ticket-worktrees repo row; with both plugins off neither";
      let offContext = null;
      try {
        const openPopup = async (target) => {
          await target.click("#workspaceConfigButton");
          await target.waitForFunction("!document.querySelector('#workspaceConfig').hidden", { timeout: 5000 });
        };
        const closePopup = async (target) => {
          await target.keyboard.press("Escape");
          await target.waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 3000 });
        };
        const readToggle = (name) => {
          const input = document.getElementById("workspaceConfigAutoOpen");
          const slot = document.getElementById("workspaceConfigPluginFields");
          const kids = slot?.parentElement ? [...slot.parentElement.children] : [];
          const rect = input?.getBoundingClientRect();
          return {
            present: Boolean(input),
            visible: Boolean(rect && rect.width > 0 && rect.height > 0),
            inSlot: Boolean(input && slot?.contains(input)),
            slotDisplay: slot ? getComputedStyle(slot).display : null,
            order: [
              kids.findIndex((el) => el.querySelector?.("#workspaceConfigTicketAdd")),
              kids.indexOf(slot),
              kids.findIndex((el) => el.querySelector?.("#workspaceConfigBaseDir")),
            ],
            slotChildren: slot ? slot.children.length : null,
            repoField: Boolean(slot?.querySelector("#workspaceConfigTicketWorktreesRepo")),
            checked: input ? input.checked : null,
            stored: name ? window.__workspaces.list().find((w) => w.name === name)?.autoOpenReports ?? null : null,
          };
        };
        await openPopup(page);
        const on = await page.evaluate(readToggle, renamed);
        await page.click("#workspaceConfigAutoOpen");
        const flipped = await page.waitForFunction(
          (name, was) => window.__workspaces.list().find((w) => w.name === name)?.autoOpenReports === !was,
          { timeout: 3000 }, renamed, on.stored,
        ).then(() => true).catch(() => false);
        await page.click("#workspaceConfigAutoOpen"); // back as it was
        await page.waitForFunction(
          (name, was) => window.__workspaces.list().find((w) => w.name === name)?.autoOpenReports === was,
          { timeout: 3000 }, renamed, on.stored,
        ).catch(() => {});
        await closePopup(page);

        const realConfig = await (await fetch(`${url}/api/config`)).json();
        const offIds = new Set(["report-watcher", "ticket-worktrees"]);
        realConfig.plugins = (realConfig.plugins || []).map((entry) => (offIds.has(entry.id) ? { ...entry, state: "off" } : entry));
        realConfig.terminalTargets = (realConfig.terminalTargets || []).filter((type) => type !== "ticket");
        offContext = await browser.createBrowserContext();
        const offPage = await offContext.newPage();
        await offPage.setViewport({ width: 1440, height: 900 });
        await offPage.setRequestInterception(true);
        offPage.on("request", (request) => {
          if (request.isInterceptResolutionHandled()) return;
          if (new URL(request.url()).pathname === "/api/config") {
            request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(realConfig) });
          } else {
            request.continue();
          }
        });
        await offPage.goto(url, { waitUntil: "domcontentloaded" });
        await offPage.waitForFunction("window.__workspaces && window.__workspaces.ready() === true && window.__plugins", { timeout: 15000 });
        await offPage.evaluate(() => window.__plugins.ready());
        await openPopup(offPage);
        const off = await offPage.evaluate(readToggle, null);
        await closePopup(offPage);
        record(
          autoOpenCheck,
          on.present && on.visible && on.inSlot && on.slotDisplay === "contents" &&
            on.order[0] >= 0 && on.order[0] < on.order[1] && on.order[1] < on.order[2] &&
            typeof on.stored === "boolean" && on.checked === on.stored && flipped && on.repoField &&
            !off.present && !off.repoField && off.slotChildren === 0,
          JSON.stringify({ on, flipped, off }),
        );
      } catch (e) {
        record(autoOpenCheck, false, e.message);
      } finally {
        await offContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
      // Re-open for the rest of the section (Enter closed it).
      await page.click("#workspaceConfigButton");
      await page.waitForFunction("!document.querySelector('#workspaceConfig').hidden", { timeout: 5000 });
      // The empty base-dir field's placeholder names the server's default dir
      // (/api/config.defaultDir), so an empty field reads as "<dir> (default)".
      const baseDirField = await page.$eval("#workspaceConfigBaseDir", (el) => ({ value: el.value, placeholder: el.placeholder }));
      record(
        "workspace config: an empty base dir's placeholder reads \"<defaultDir> (default)\"",
        baseDirField.value === "" && baseDirField.placeholder === `${tmp.project} (default)`,
        JSON.stringify(baseDirField),
      );
      const nameVal = await page.$eval("#workspaceConfigName", (el) => el.value);
      await page.evaluate(() => { document.querySelector("#workspaceConfigTicketInput").value = "OPS-462"; });
      await page.click("#workspaceConfigTicketAdd button");
      await page.waitForFunction(
        "document.querySelectorAll('#workspaceConfigTickets .workspace-config-ticket').length === 1",
        { timeout: 6000 },
      );
      const ticketId = await page.$eval(".workspace-config-ticket .workspace-config-ticket-id", (el) => el.textContent);
      const ticketHref = await page.$eval(".workspace-config-ticket .workspace-config-ticket-id", (el) => el.getAttribute("href"));
      // Ensure auto-open is CHECKED (it now defaults on, so don't blindly toggle).
      await page.evaluate(() => {
        const c = document.querySelector("#workspaceConfigAutoOpen");
        if (!c.checked) c.click();
      });
      // Set a base terminal dir (a real allowed dir so a later '+' spawn works).
      await page.evaluate((dir) => {
        const el = document.querySelector("#workspaceConfigBaseDir");
        el.value = dir;
        el.dispatchEvent(new Event("blur"));
      }, tmp.project);
      await new Promise((r) => setTimeout(r, 500));
      const persisted = await page.evaluate(() => {
        const ws = window.__workspaces.list().find((w) => (w.tickets || []).some((t) => t.identifier === "OPS-462"));
        return ws
          ? {
              tickets: ws.tickets.map((t) => t.identifier),
              ticketUrl: ws.tickets.find((t) => t.identifier === "OPS-462")?.url ?? null,
              autoOpenReports: !!ws.autoOpenReports,
              baseTerminalDir: ws.baseTerminalDir,
            }
          : null;
      });
      // A per-ticket terminal button (accent) appears in the spawn bar.
      const ticketBtn = await page.$eval(
        "#terminalSpawnBar .terminal-ticket-button .terminal-ticket-label",
        (el) => el.textContent,
      ).catch(() => null);
      const okCfg =
        !!nameVal &&
        ticketId === "OPS-462" &&
        ticketBtn === "OPS-462" &&
        persisted &&
        persisted.tickets.includes("OPS-462") &&
        persisted.autoOpenReports === true &&
        persisted.baseTerminalDir === tmp.project;
      record("workspace config: name + ticket + auto-open + base-dir persist, per-ticket button", okCfg, JSON.stringify({ nameVal, ticketId, ticketBtn, persisted }));
      // No Linear workspace slug here (LINEAR_WORKSPACE "", no API): a bare
      // pasted ID gets no URL and its ID renders without a link, never one into
      // a built-in workspace (phase 1 increment 1.6).
      record(
        "workspace config: a bare ticket ID without a Linear workspace slug gets no URL and no link",
        ticketHref === null && persisted?.ticketUrl === "",
        JSON.stringify({ ticketHref, ticketUrl: persisted?.ticketUrl }),
      );

      // Browse base dir via the file picker (directory mode), WHILE the config is
      // still open: it closes the config, opens the picker showing dirs-only (the
      // file is hidden), "Use this folder" picks the cwd, and the config reopens
      // with a non-empty base dir.
      try {
        await page.click("#workspaceConfigBaseDirBrowse");
        // Wait for: config hidden, picker visible in dir-mode (choose button), AND
        // the dir listing actually rendered (loadRoot is async after show).
        await page.waitForFunction(
          "document.querySelector('#workspaceConfig').hidden && !document.querySelector('#filePicker').hidden && !document.querySelector('#filePickerChooseDir').hidden && [...document.querySelectorAll('#filePickerList .file-picker-name')].some((e) => e.textContent === 'subdir')",
          { timeout: 5000 },
        );
        const rowNames = await page.$$eval("#filePickerList .file-picker-name", (els) => els.map((e) => e.textContent));
        const dirModeOk = rowNames.includes("subdir") && !rowNames.includes("note.txt");
        await page.click("#filePickerChooseDir");
        await page.waitForFunction(
          "document.querySelector('#filePicker').hidden && !document.querySelector('#workspaceConfig').hidden",
          { timeout: 5000 },
        );
        const baseDirVal = await page.$eval("#workspaceConfigBaseDir", (el) => el.value);
        record("base-dir Browse: dir picker (files hidden) + Use-this-folder fills the field", dirModeOk && !!baseDirVal, JSON.stringify({ rowNames, baseDirVal }));
      } catch (e) {
        record("base-dir Browse: dir picker (files hidden) + Use-this-folder fills the field", false, e.message);
      }

      // Close the config so the per-ticket spawn-bar click below isn't covered.
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        "(() => { const m = document.querySelector('#workspaceConfig'); return m && m.hidden; })()",
        { timeout: 5000 },
      );

      // Clicking the per-ticket button spawns a terminal (worktree resolution
      // falls back to the base dir since tmp.project isn't a git repo).
      const termsBefore = await page.$$eval("#terminalWindows .xterm, #masterRegion .xterm", (e) => e.length);
      await page.click("#terminalSpawnBar .terminal-ticket-button");
      const spawned = await page
        .waitForFunction(
          `document.querySelectorAll('#terminalWindows .xterm, #masterRegion .xterm').length > ${termsBefore}`,
          { timeout: 15000 },
        )
        .then(() => true)
        .catch(() => false);
      record("per-ticket button spawns a terminal", spawned);

      // Workspace-folder controls: the settings popup shows the workspace's OWN
      // dedicated folder (<WORKSPACES_DIR>/<id>, derived server-side) and the
      // "Open in terminal" button spawns a shell cwd'd there.
      await page.click("#workspaceConfigButton");
      await page.waitForFunction("!document.querySelector('#workspaceConfig').hidden", { timeout: 5000 });
      const dirShown = await page
        .waitForFunction(
          (prefix) =>
            (document.querySelector("#workspaceConfigDirPath")?.textContent || "").startsWith(prefix),
          { timeout: 5000 },
          tmp.workspaces,
        )
        .then(() => true)
        .catch(() => false);
      const dirPath = await page.$eval("#workspaceConfigDirPath", (el) => el.textContent);
      const hasDirBtns = await page.evaluate(
        () =>
          !!document.querySelector("#workspaceConfigDirTerminal") &&
          !!document.querySelector("#workspaceConfigDirCopy"),
      );
      const termsBeforeHome = await page.$$eval("#terminalWindows .xterm, #masterRegion .xterm", (e) => e.length);
      await page.click("#workspaceConfigDirTerminal");
      const homeClosed = await page
        .waitForFunction("document.querySelector('#workspaceConfig').hidden", { timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      const homeSpawned = await page
        .waitForFunction(
          `document.querySelectorAll('#terminalWindows .xterm, #masterRegion .xterm').length > ${termsBeforeHome}`,
          { timeout: 15000 },
        )
        .then(() => true)
        .catch(() => false);
      record(
        "workspace folder: settings shows the per-workspace dir + Open-in-terminal spawns there",
        dirShown && hasDirBtns && /\/ws_[0-9a-f]+$/.test(dirPath) && homeClosed && homeSpawned,
        JSON.stringify({ dirPath, hasDirBtns, homeClosed, homeSpawned }),
      );
    } catch (e) {
      record("workspace config: name + ticket + auto-open + base-dir persist, per-ticket button", false, e.message);
    }

    // N — a page refresh RESTORES the active workspace (does not jump to the
    // first). Switch to the last tab (not workspaces[0], the old jump target),
    // let the active pointer persist, reload, and assert it's still active.
    try {
      const keys = await page.$$eval("#tabs .tab[data-workspace-key]", (els) => els.map((e) => e.dataset.workspaceKey));
      if (keys.length >= 2) {
        const target = keys[keys.length - 1];
        await page.evaluate((k) => document.querySelector(`#tabs .tab[data-workspace-key="${k}"]`)?.click(), target);
        await page.waitForFunction(
          `document.querySelector('#tabs .tab.active')?.dataset.workspaceKey === ${JSON.stringify(target)}`,
          { timeout: 5000 },
        );
        await new Promise((r) => setTimeout(r, 250)); // let saveStateSoon (80ms) flush to localStorage
        await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
        const restored = await page
          .waitForFunction(
            `document.querySelector('#tabs .tab.active')?.dataset.workspaceKey === ${JSON.stringify(target)}`,
            { timeout: 8000 },
          )
          .then(() => true)
          .catch(() => false);
        const activeAfter = await page.$eval("#tabs .tab.active", (e) => e.dataset.workspaceKey).catch(() => null);
        record("refresh restores the active workspace (no jump to first)", restored, JSON.stringify({ target, activeAfter, first: keys[0] }));
      } else {
        record("refresh restores the active workspace (no jump to first)", false, "need >=2 visible workspaces");
      }
    } catch (e) {
      record("refresh restores the active workspace (no jump to first)", false, e.message);
    }

    // O — activity-color CSS contract: the breathing "agent is running" classes
    // the JS applies (report-ai-*) MUST actually be styled for BOTH surfaces —
    // the sidebar rows (.workspace-row) and the tabs (.tab). A class with no
    // matching selector is silently dead color (the .report-row orphan that
    // killed the sidebar indicator for ages). Prove each selector is live by
    // toggling the class on a real element and watching computed style move.
    try {
      const cssLive = await page.evaluate(() => {
        const liveFor = (sel) => {
          const el =
            document.querySelector(sel + ":not(.open-file)") ||
            document.querySelector(sel);
          if (!el) return { found: false };
          const had = el.className;
          const base = getComputedStyle(el).boxShadow;
          el.classList.add("report-ai-running");
          const lit = getComputedStyle(el).boxShadow;
          el.className = had; // restore
          return { found: true, changed: lit !== base && lit !== "none", base, lit };
        };
        return { row: liveFor(".workspace-row"), tab: liveFor("#tabs .tab") };
      });
      record(
        "activity color: .workspace-row.report-ai-running is styled (sidebar breathes)",
        cssLive.row.found && cssLive.row.changed,
        JSON.stringify(cssLive.row),
      );
      record(
        "activity color: .tab.report-ai-running is styled (tab breathes)",
        cssLive.tab.found && cssLive.tab.changed,
        JSON.stringify(cssLive.tab),
      );
    } catch (e) {
      record("activity color: report-ai-* selectors are live", false, e.message);
    }

    // Z — regression: with a SINGLE terminal (no stack), the master window
    // fills the full width, so its own close button sits at the top-right —
    // directly under the floating "+" spawn button. It must NOT overlap it.
    // (requests req_mr2ne1cw / req_mr2o4u9g: "the + is right on top of the X
    // when there is a single terminal".) A fresh workspace guarantees the lone
    // terminal is the master with no file-window master and no stack.
    try {
      const wsId = await page.evaluate(async () => {
        const created = await window.__workspaces.create({ name: "Overlap WS" });
        return created && (created.id || (created.workspace && created.workspace.id));
      });
      // Switch to it. The #tabs strip re-renders on deltas, so query+click in
      // one frame (a separate page.click can hit a detached node) and confirm
      // the switch landed before spawning.
      await page.waitForFunction(
        `!!document.querySelector('#tabs .tab[data-workspace-key="${wsId}"]')`,
        { timeout: 5000 },
      );
      await page.evaluate((id) => document.querySelector(`#tabs .tab[data-workspace-key="${id}"]`)?.click(), wsId);
      await page.waitForFunction(
        `document.querySelector('#tabs .tab.active[data-workspace-key]')?.getAttribute('data-workspace-key') === ${JSON.stringify(wsId)}`,
        { timeout: 5000 },
      );
      // The freshly-opened workspace has an empty master region.
      await page.waitForFunction(
        "!document.querySelector('#masterRegion .xterm') && !document.querySelector('#masterRegion .file-window')",
        { timeout: 5000 },
      ).catch(() => {});
      // Spawn via an in-page .click() — a lingering toast/overlay can sit over
      // the spawn bar and steal a coordinate-based page.click; calling the
      // handler directly is what we're exercising anyway.
      await page.evaluate(() => document.querySelector("#addTerminalButton")?.click());
      // Renderer-agnostic (WebGL leaves .xterm-rows empty; see check E).
      await page.waitForFunction(
        "(() => { const r = document.querySelector('#masterRegion .xterm-rows'); " +
          "return (r && r.children.length > 0) || !!document.querySelector('#masterRegion .xterm-screen canvas'); })()",
        { timeout: 15000 },
      );
      const geo = await page.evaluate(() => {
        const plus = document.querySelector("#addTerminalButton");
        const close = document.querySelector("#masterRegion .terminal-close");
        if (!plus || !close) return { missing: !plus ? "plus" : "close" };
        const p = plus.getBoundingClientRect();
        const c = close.getBoundingClientRect();
        const overlap = p.left < c.right && c.left < p.right && p.top < c.bottom && c.top < p.bottom;
        const hasStack = document.querySelector("#windowLayout").classList.contains("has-terminals");
        return { overlap, gap: Math.round(p.left - c.right), hasStack };
      });
      record(
        "single-terminal master: close button clears the floating '+' (no overlap)",
        geo && geo.overlap === false && geo.hasStack === false && geo.gap >= 0,
        JSON.stringify(geo),
      );
    } catch (e) {
      record("single-terminal master: close button clears the floating '+' (no overlap)", false, e.message);
    }

    // S — a doc's scroll position survives a PAGE REFRESH. Followup to E5's
    // workspace-switch regression: the position now lives in the persisted
    // device-local state (localStorage fileScrollTops), so a reload must boot
    // back into the workspace with the doc restored, not at the top. Runs LAST
    // (its reload perturbs the timing-fragile spawn checks when run mid-suite;
    // reloads are proven safe here — section N already did one).
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const tallAbs = path.join(tmp.files, "tall.md");
      const wsId = await page.evaluate(async (absPath) => {
        const created = await window.__workspaces.create({ name: "scroll refresh" });
        const id = created && (created.id || (created.workspace && created.workspace.id));
        if (id) await window.__workspaces.addItem(id, { type: "file", ref: { path: absPath }, title: "tall.md" });
        return id;
      }, tallAbs);
      await sleep(400);
      await page.evaluate((key) => {
        document.querySelector(`.workspace-row[data-workspace-key="${key}"]`)?.click();
      }, wsId);
      await page.waitForFunction(
        "(() => { const b = document.querySelector('.file-window-body.file-window-markdown'); return b && /ZTALL/.test(b.innerText); })()",
        { timeout: 8000 },
      );
      const setTop = await page.evaluate(() => {
        const b = document.querySelector(".file-window-body.file-window-markdown");
        b.scrollTop = 320;
        return b.scrollTop; // reads back clamped — proves the doc is actually scrollable
      });
      await sleep(300); // let the scroll listener's saveStateSoon (80ms) flush to localStorage

      await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
      await page.waitForFunction(
        "(() => { const b = document.querySelector('.file-window-body.file-window-markdown'); return b && /ZTALL/.test(b.innerText); })()",
        { timeout: 8000 },
      );
      await sleep(300);
      const afterReload = await page.evaluate(() => {
        const b = document.querySelector(".file-window-body.file-window-markdown");
        return b ? b.scrollTop : null;
      });
      const reloadOk = setTop > 0 && afterReload != null && Math.abs(afterReload - setTop) <= 4;
      record("doc scroll position survives a page refresh", reloadOk,
        `set=${setTop} afterReload=${afterReload}`);

      await page.evaluate(async (rm) => { await window.__workspaces.remove(rm); }, wsId);
      await sleep(300);
    } catch (e) {
      record("doc scroll position survives a page refresh", false, e.message);
    }

    // T — the FOCUSED window survives a PAGE REFRESH. Placement (which window is
    // master) already persisted, but the active-window pointer did not, so every
    // reload fell through restoreActiveWindowForGroup's "first terminal" fallback
    // and yanked focus onto the master pane, off the window being worked in. Two
    // file windows, no ptys (deterministic): focus the STACK one, reload, and
    // assert it is still the focused window and still in the stack.
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const focusPaths = { a: path.join(tmp.files, "sample.md"), b: path.join(tmp.files, "tall.md") };
      const wsId = await page.evaluate(async (paths) => {
        const created = await window.__workspaces.create({ name: "focus refresh" });
        const id = created && (created.id || (created.workspace && created.workspace.id));
        if (id) {
          await window.__workspaces.addItem(id, { type: "file", ref: { path: paths.a }, title: "focus-a.md" });
          await window.__workspaces.addItem(id, { type: "file", ref: { path: paths.b }, title: "focus-b.md" });
        }
        return id;
      }, focusPaths);
      await sleep(400);
      await page.evaluate((key) => {
        document.querySelector(`.workspace-row[data-workspace-key="${key}"]`)?.click();
      }, wsId);
      await page.waitForFunction(
        "!!document.querySelector('#masterRegion .file-window[data-file-id]') && !!document.querySelector('#terminalWindows .file-window[data-file-id]')",
        { timeout: 8000 },
      );
      // Focus the STACK window the way the user does — a real mousedown.
      const target = await page.evaluate(() => {
        const el = document.querySelector("#terminalWindows .file-window[data-file-id]");
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        return el.dataset.fileId;
      });
      const focusedBefore = await page.evaluate(
        () => document.querySelector(".file-window.window-focused")?.dataset.fileId || null,
      );
      await sleep(300); // let saveStateSoon (80ms) flush to localStorage

      await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
      await page.waitForFunction(
        `!!document.querySelector('#terminalWindows .file-window[data-file-id="${target}"]')`,
        { timeout: 8000 },
      );
      await sleep(400);
      const after = await page.evaluate(() => ({
        focused: document.querySelector(".file-window.window-focused")?.dataset.fileId || null,
        inStack: !!document.querySelector("#terminalWindows .file-window.window-focused"),
      }));
      record(
        "focused window survives a page refresh (no jump to the master pane)",
        focusedBefore === target && after.focused === target && after.inStack,
        JSON.stringify({ target, focusedBefore, after }),
      );

      await page.evaluate(async (rm) => { await window.__workspaces.remove(rm); }, wsId);
      await sleep(300);
    } catch (e) {
      record("focused window survives a page refresh (no jump to the master pane)", false, e.message);
    }

    // W — WAKE task system: the tasks channel drives the hot strip + the modal
    // popup, and a keystroke verb round-trips over the WS. Gated on the tasks flag
    // (enabled in this smoke's env). Uses the _test seam to inject a hot loop
    // without a real agent, plus a normal capture for a cool tray row.
    try {
      await ensureToolFrameClosed();
      const wakeSidebarFixtures = await page.evaluate(async () => {
        const hotResponse = await fetch("/api/tasks/_test/hot-signal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ terminalId: "SMOKE-T1", type: "completion", title: "smoke agent · review" }),
        });
        const hotId = (await hotResponse.json()).result?.id || null;
        const capture = async (body) => {
          const response = await fetch("/api/tasks/capture", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return (await response.json()).id || null;
        };
        const trayId = await capture({ title: "smoke cool task" });
        const todayId = await capture({ title: "smoke today task" });
        await fetch("/api/tasks/pick", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: todayId }),
        });
        const asleepId = await capture({
          title: "smoke dormant task",
          wakeAt: Date.now() + 24 * 3600_000,
        });
        return { hotId, trayId, todayId, asleepId };
      });
      // The strip reflects the hot loop (WS delta -> renderStrip; unhides).
      await page.waitForFunction(
        "(() => { const s = document.querySelector('#wakeStrip'); return s && !s.hidden && s.querySelector('.wake-strip-row'); })()",
        { timeout: 8000 },
      );
      const stripText = await page.evaluate(() => document.querySelector("#wakeStrip")?.innerText || "");
      record("wake: hot strip shows the in-flight loop", /smoke agent/.test(stripText), stripText.slice(0, 80));
      // The dormant fixture arrives on its own delta; wait for its Sleeping row.
      await page.waitForFunction(
        (id) => [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
          .some((row) => row.dataset.taskId === id),
        { timeout: 8000 },
        wakeSidebarFixtures.asleepId,
      );
      const stripLanes = await page.evaluate((asleepId) => {
        const strip = document.querySelector("#wakeStrip");
        const rows = [...strip.querySelectorAll(".wake-strip-row")];
        const sleepRow = rows.find((row) => row.classList.contains("wake-strip-sleep-row"));
        return {
          rows: rows.map((row) => row.querySelector(".nm")?.textContent || ""),
          hotIndex: rows.findIndex((row) => row.classList.contains("wake-strip-hot-row")),
          sleepIndexes: rows
            .map((row, index) => row.classList.contains("wake-strip-sleep-row") ? index : -1)
            .filter((index) => index >= 0),
          taskIndexes: rows
            .map((row, index) => row.classList.contains("wake-strip-task-row") ? index : -1)
            .filter((index) => index >= 0),
          taskStates: [...strip.querySelectorAll(".wake-strip-task-row")].map(
            (row) => row.querySelector(".lane")?.textContent || "",
          ),
          sleepId: sleepRow?.dataset.taskId || null,
          sleepWhen: sleepRow?.querySelector(".when")?.textContent || "",
          sleepTerm: sleepRow?.hasAttribute("data-term") ?? null,
          dormantAsTask: [...strip.querySelectorAll(".wake-strip-task-row")]
            .some((row) => row.dataset.taskId === asleepId),
          heads: [...strip.querySelectorAll(".wake-strip-head")].map((head) =>
            ["hot", "sleeping", "tasks"].find((name) => head.classList.contains(name)) || "?"),
        };
      }, wakeSidebarFixtures.asleepId);
      record(
        "wake: Hot, then Sleeping (the dormant task, forward label), then awake Tray-then-Today",
        stripLanes.hotIndex === 0 &&
          stripLanes.heads.join(",") === "hot,sleeping,tasks" &&
          stripLanes.sleepIndexes.length === 1 &&
          stripLanes.sleepIndexes[0] > stripLanes.hotIndex &&
          stripLanes.sleepId === wakeSidebarFixtures.asleepId &&
          stripLanes.rows[stripLanes.sleepIndexes[0]].includes("smoke dormant task") &&
          /^(tmrw|[A-Z][a-z]{2}) \d\d:\d\d$/.test(stripLanes.sleepWhen) &&
          stripLanes.sleepTerm === false &&
          !stripLanes.dormantAsTask &&
          stripLanes.taskIndexes.length === 2 &&
          stripLanes.taskIndexes.every((index) => index > stripLanes.sleepIndexes[0]) &&
          stripLanes.rows[stripLanes.taskIndexes[0]].includes("smoke cool task") &&
          stripLanes.rows[stripLanes.taskIndexes[1]].includes("smoke today task") &&
          stripLanes.taskStates.join(",") === "tray,today",
        JSON.stringify(stripLanes),
      );

      // FIX B — the topbar ☼ badge is the surface that SURVIVES the Slack Messages /
      // requests overlays (position:fixed; inset:56px; z-index:30), which paint over
      // the in-pane #wakeStrip. Assert: (1) the badge shows the live hot count and is
      // visible; (2) the toggle sits in the top bar ABOVE the overlay inset while the
      // strip sits BELOW it (the occlusion the badge exists to defeat); (3) the loop,
      // which arrived as a WS DELTA, fired the new-arrival pulse (never a snapshot).
      const badge = await page.evaluate(() => {
        const b = document.querySelector("#wakeToggleBadge");
        const btn = document.querySelector("#wakeToggle");
        const strip = document.querySelector("#wakeStrip");
        return {
          text: b?.innerText || "",
          hidden: b ? b.hidden : true,
          toggleBottom: btn?.getBoundingClientRect().bottom ?? null,
          stripTop: strip?.getBoundingClientRect().top ?? null,
          pulsed: btn?.classList.contains("wake-toggle-pulse") ?? false,
        };
      });
      record("wake: topbar badge shows the hot count", badge.text === "1" && !badge.hidden, JSON.stringify(badge));
      record(
        "wake: toggle sits above the strip's region (which Messages/requests overlays occlude)",
        badge.toggleBottom != null && badge.stripTop != null && badge.toggleBottom <= badge.stripTop,
        JSON.stringify({ toggleBottom: badge.toggleBottom, stripTop: badge.stripTop }),
      );
      record("wake: a delta-arrived hot loop pulses the toggle", badge.pulsed);

      // The home-row chord remains reserved for workspace switching even while
      // WAKE is enabled; it must not open the modal.
      await leaderChord("k");
      const reservedKeyKept = await page.evaluate(
        () => document.querySelector("#wakeView")?.hidden === true,
      );
      record("wake: reserved ,k does not open the modal", reservedKeyKept);

      // Open the modal via WAKE's bare `q` command.
      await bareCommand("q");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 });
      const modal = await page.evaluate(() => {
        const v = document.querySelector("#wakeView");
        const rows = [...v.querySelectorAll(".wake-row .nm")].map((n) => n.innerText);
        return { rows, hasHot: !!v.querySelector(".wake-pill.hot") };
      });
      record(
        "wake: q opens the modal with hot + tray rows",
        modal.hasHot && modal.rows.some((t) => /smoke cool task/.test(t)) && modal.rows.some((t) => /smoke agent/.test(t)),
        JSON.stringify(modal.rows).slice(0, 120),
      );

      // `q` toggles it CLOSED (the modal's own router handles the bare key while
      // it owns the keyboard), then reopen for the verb check below.
      await bareCommand("q");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });
      record("wake: q toggles the modal closed", true);
      await bareCommand("q");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 });

      // A verb round-trips: daySel=0 is the oldest hot loop; `d` (done) clears it,
      // which the server broadcasts back. Awake cool tasks keep the left WAKE
      // surface alive underneath it.
      await page.keyboard.press("d");
      await page.waitForFunction(
        "(() => { const s = document.querySelector('#wakeStrip'); return s && !s.querySelector('.wake-strip-hot-row') && s.querySelectorAll('.wake-strip-task-row').length === 2; })()",
        { timeout: 8000 },
      );
      record("wake: a verb (done) clears the hot loop over the WS", true);
      record(
        "wake: clearing Hot leaves normal tasks visible in the left WAKE surface",
        await page.evaluate(() => {
          const strip = document.querySelector("#wakeStrip");
          return !strip.hidden &&
            strip.innerText.includes("smoke cool task") &&
            strip.innerText.includes("smoke today task");
        }),
      );

      // Escape closes the modal.
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });
      record("wake: Escape closes the modal", true);

      // Shift+Y is the hot lane's BACKWARD walk, never a task walk (the walk-back
      // checks with live loops run in the hot-row section below). Hot is empty
      // here — `d` above cleared it — so every Shift+Y is a miss, and a miss
      // must not fall through to a task verb: in the WAKE modal bare `y` parks
      // the selected row, and on a focused strip task row bare `y` opens park
      // for that row. Physical Shift+Y (normalizedKey itself lowercases
      // printable keys) is what reaches both routers.
      const shiftY = async () => {
        await page.keyboard.down("Shift");
        await page.keyboard.press("y");
        await page.keyboard.up("Shift");
      };
      const trayTaskState = () =>
        page.evaluate(async (id) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return (snapshot.tasks || []).find((task) => task.id === id)?.state || null;
        }, wakeSidebarFixtures.trayId);
      await bareCommand("q");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 });
      await page.waitForFunction(
        "document.querySelector('#wakeDaySurface .wake-row.selected .nm')?.textContent.includes('smoke cool task')",
        { timeout: 5000 },
      );
      await shiftY();
      const modalShiftY = await page.evaluate(() => ({
        wakeOpen: document.querySelector("#wakeView")?.hidden === false,
        durOpen: Boolean(document.querySelector("#wakeDurInput")),
        line: document.querySelector("#wakeStateLine")?.textContent || "",
      }));
      modalShiftY.trayState = await trayTaskState();
      record(
        "wake: Shift+Y in the modal with Hot empty misses without parking the selected task",
        modalShiftY.wakeOpen &&
          !modalShiftY.durOpen &&
          /no hot events/.test(modalShiftY.line) &&
          modalShiftY.trayState === "tray",
        JSON.stringify(modalShiftY),
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });

      // A clicked strip task row is the keyboard context: direct d/s/etc resolve
      // its immutable data-task-id, and Shift+Y there is still the hot walk.
      const clickStripTask = async (id) => {
        await page.click(`#wakeStrip .wake-strip-task-row[data-task-id="${id}"]`);
        await page.waitForFunction(
          (taskId) => document.activeElement?.dataset?.taskId === taskId,
          { timeout: 5000 },
          id,
        );
      };
      await clickStripTask(wakeSidebarFixtures.trayId);
      await shiftY();
      const rowShiftY = await page.evaluate(() => ({
        focusedId: document.activeElement?.dataset?.taskId || null,
        wakeOpen: document.querySelector("#wakeView")?.hidden === false,
        status: document.querySelector("#status")?.textContent || "",
      }));
      rowShiftY.trayState = await trayTaskState();
      record(
        "wake: Shift+Y on a focused strip task row misses without walking or parking tasks",
        rowShiftY.focusedId === wakeSidebarFixtures.trayId &&
          !rowShiftY.wakeOpen &&
          /no hot events/.test(rowShiftY.status) &&
          rowShiftY.trayState === "tray",
        JSON.stringify(rowShiftY),
      );

      // `d` is caught by the focused row before the underlying terminal's hot
      // context/global router. It must remove exactly the clicked task.
      await page.keyboard.press("d");
      await page.waitForFunction(
        async ({ removedId, keptId }) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return !(snapshot.tasks || []).some((task) => task.id === removedId) &&
            (snapshot.tasks || []).some((task) => task.id === keptId) &&
            document.querySelectorAll("#wakeStrip .wake-strip-task-row").length === 1;
        },
        { timeout: 8000 },
        { removedId: wakeSidebarFixtures.trayId, keptId: wakeSidebarFixtures.todayId },
      );
      record("wake: d completes the exact clicked strip task", true);

      // The remaining task's `s` opens the existing exact-id sleep editor; once
      // confirmed it becomes dormant and disappears from the left surface (the
      // pre-existing dormant fixture was never shown).
      await clickStripTask(wakeSidebarFixtures.todayId);
      await page.keyboard.press("s");
      await page.waitForFunction(
        (title) => {
          const view = document.querySelector("#wakeView");
          return view?.hidden === false &&
            view.querySelector(".wake-row.selected .nm")?.textContent.includes(title) &&
            document.activeElement === document.querySelector("#wakeDurInput");
        },
        { timeout: 5000 },
        "smoke today task",
      );
      record("wake: s opens sleep for the exact clicked strip task", true);
      // A task delta lands mid-typing and inserts a Tray row ABOVE the focused
      // editor's Today row (4.31c): the rows are keyed by task id, so the input
      // stays the same focused node with its text and its caret (between "1"
      // and "m"), and the selection stays on its task.
      await page.keyboard.type("1m");
      await page.keyboard.press("ArrowLeft");
      const renderRaceId = "smoke-render-race";
      const raceMid = await page.evaluate((id) => {
        const input = document.querySelector("#wakeDurInput");
        window.__wakeRaceInput = input;
        const socket = window.__smokeSockets?.["/api/tasks/socket"];
        if (!socket) return { error: "no tracked task socket" };
        socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "delta", task: {
          id, title: "smoke render race", source: "manual", lane: "cool", state: "tray",
          surfaceReason: "capture", stateTimes: { surfacedAt: 1 }, createdAt: Date.now(), seq: 1 } }) }));
        return {
          injected: true,
          inserted: [...document.querySelectorAll("#wakeDaySurface .wake-row .nm")]
            .some((nm) => nm.textContent.includes("smoke render race")),
          sameNode: document.querySelector("#wakeDurInput") === input,
          focused: document.activeElement === input,
        };
      }, renderRaceId);
      await page.keyboard.type("7");
      const raceAfter = await page.evaluate(() => ({
        value: document.querySelector("#wakeDurInput")?.value || "",
        sameNode: document.querySelector("#wakeDurInput") === window.__wakeRaceInput,
        focused: document.activeElement === window.__wakeRaceInput,
        selected: document.querySelector("#wakeDaySurface .wake-row.selected .nm")?.textContent || "",
      }));
      await page.evaluate((id) => {
        window.__smokeSockets?.["/api/tasks/socket"]?.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify({ type: "delta", removed: true, task: { id } }) }));
        delete window.__wakeRaceInput;
      }, renderRaceId);
      record("wake: a task delta landing while you type a sleep time keeps the same focused input, its text and caret",
        raceMid.injected && raceMid.inserted && raceMid.sameNode && raceMid.focused &&
          raceAfter.sameNode && raceAfter.focused && raceAfter.value === "17m" &&
          raceAfter.selected.includes("smoke today task"),
        JSON.stringify({ raceMid, raceAfter }));
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        async (id) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return (snapshot.tasks || []).find((task) => task.id === id)?.state === "asleep" &&
            !document.querySelector("#wakeStrip .wake-strip-task-row") &&
            [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
              .some((row) => row.dataset.taskId === id);
        },
        { timeout: 8000 },
        wakeSidebarFixtures.todayId,
      );
      const sleptMove = await page.evaluate(() => ({
        hidden: document.querySelector("#wakeStrip")?.hidden,
        sleeping: [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")].map((row) => ({
          id: row.dataset.taskId,
          when: row.querySelector(".when")?.textContent || "",
        })),
        ledger: [...document.querySelectorAll("#wakeLedgerScroll .wake-lrow .nm")]
          .map((row) => row.textContent),
      }));
      record(
        "wake: a slept normal task moves from the task rows into Sleeping, soonest first (and stays in the ledger)",
        sleptMove.hidden === false &&
          sleptMove.sleeping.map((row) => row.id).join(",") ===
            [wakeSidebarFixtures.todayId, wakeSidebarFixtures.asleepId].join(",") &&
          /^in 1[67]m$/.test(sleptMove.sleeping[0]?.when || "") &&
          sleptMove.ledger.some((text) => text.includes("smoke today task")),
        JSON.stringify(sleptMove),
      );
      await page.click("#wakeClose");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });

      // More than six tasks exercises the bounded strip window: six rows and a
      // "+N" count for the rest.
      const overflowTaskIds = await page.evaluate(async () => {
        const ids = [];
        for (let i = 1; i <= 7; i += 1) {
          const response = await fetch("/api/tasks/capture", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: `smoke overflow ${i}` }),
          });
          ids.push((await response.json()).id);
        }
        return ids;
      });
      let overflowBounded = true;
      try {
        await page.waitForFunction(
          "document.querySelectorAll('#wakeStrip .wake-strip-task-row').length === 6 && document.querySelector('#wakeStrip .wake-strip-head.tasks .wake-strip-more')?.textContent === '+1'",
          { timeout: 8000 },
        );
      } catch {
        overflowBounded = false;
      }
      record(
        "wake: the strip bounds normal tasks to six rows plus a +N count",
        overflowBounded,
        JSON.stringify(await page.evaluate(() => ({
          rows: document.querySelectorAll("#wakeStrip .wake-strip-task-row").length,
          more: document.querySelector("#wakeStrip .wake-strip-more")?.textContent || null,
        }))),
      );
      await page.evaluate(async (ids) => {
        for (const id of ids) {
          await fetch("/api/tasks/done", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id }),
          });
        }
      }, overflowTaskIds);
      // With only sleepers left the strip stays up: Sleeping alone is a section.
      await page.waitForFunction(
        "!document.querySelector('#wakeStrip .wake-strip-task-row, #wakeStrip .wake-strip-hot-row')",
        { timeout: 8000 },
      );
      const sleepersOnly = await page.evaluate(() => {
        const strip = document.querySelector("#wakeStrip");
        return {
          hidden: strip.hidden,
          heads: [...strip.querySelectorAll(".wake-strip-head")].map((head) => head.className),
          sleepRows: strip.querySelectorAll(".wake-strip-sleep-row").length,
        };
      });
      record(
        "wake: the strip stays visible when only sleepers are left",
        sleepersOnly.hidden === false &&
          sleepersOnly.heads.length === 1 &&
          /\bsleeping\b/.test(sleepersOnly.heads[0]) &&
          !/\bafter-section\b/.test(sleepersOnly.heads[0]) &&
          sleepersOnly.sleepRows === 2,
        JSON.stringify(sleepersOnly),
      );
      await page.evaluate(async (ids) => {
        for (const id of ids) {
          await fetch("/api/tasks/done", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id }),
          });
        }
      }, [wakeSidebarFixtures.asleepId, wakeSidebarFixtures.todayId]);
      await page.waitForFunction("document.querySelector('#wakeStrip')?.hidden === true", { timeout: 8000 });

      // Regression guard (the "sidebar vanished after clearing the last hot loop"
      // bug): once BOTH sections are empty, hiding #wakeStrip must leave #tree in
      // its explicit flexible grid row rather than collapsing it to 42px.
      const treeFill = await page.evaluate(() => {
        const tree = document.querySelector("#tree");
        const pane = document.querySelector(".tree-pane");
        return {
          treeH: Math.round(tree.getBoundingClientRect().height),
          paneH: Math.round(pane.getBoundingClientRect().height),
        };
      });
      record(
        "wake: clearing every left WAKE section does NOT collapse the workspace sidebar",
        treeFill.treeH > treeFill.paneH - 80,
        JSON.stringify(treeFill),
      );

      // Manual capture: launch WAKE while the workspace list still owns focus.
      // app.js has an earlier capture-phase j/k listener for that pane; the new
      // form must outrank it or ordinary names silently move the list instead of
      // receiving their letters. Comma + every Wake verb letter likewise prove
      // that neither the leader nor the row router steals text-input keystrokes.
      await page.evaluate(async () => {
        const { focusList } = await import("/js/window.js");
        focusList();
      });
      await bareCommand("q");
      await page.waitForFunction(
        "document.querySelector('#wakeView')?.hidden === false",
        { timeout: 5000 },
      );
      await page.keyboard.press("n");
      await page.waitForFunction(
        () =>
          document.querySelector("#wakeNewTask")?.hidden === false &&
          document.activeElement === document.querySelector("#wakeNewTaskName"),
        { timeout: 5000 },
      );
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      const reverseTabTarget = await page.evaluate(() => document.activeElement?.textContent?.trim());
      await page.keyboard.press("Tab");
      const wrappedTabTarget = await page.evaluate(() => document.activeElement?.id);
      await page.keyboard.press("Tab");
      const wakeTabTarget = await page.evaluate(() => document.activeElement?.id);
      await page.keyboard.press("Tab");
      const cancelTabTarget = await page.evaluate(() => document.activeElement?.id);
      await page.keyboard.press("Tab");
      const createTabTarget = await page.evaluate(() => document.activeElement?.textContent?.trim());
      await page.keyboard.press("Tab");
      const fullWrapTarget = await page.evaluate(() => document.activeElement?.id);
      record(
        "wake: New Task traps Tab inside the dialog",
        reverseTabTarget === "Create task" &&
          wrappedTabTarget === "wakeNewTaskName" &&
          wakeTabTarget === "wakeNewTaskWake" &&
          cancelTabTarget === "wakeNewTaskCancel" &&
          createTabTarget === "Create task" &&
          fullWrapTarget === "wakeNewTaskName",
        JSON.stringify({
          reverseTabTarget,
          wrappedTabTarget,
          wakeTabTarget,
          cancelTabTarget,
          createTabTarget,
          fullWrapTarget,
        }),
      );

      // Root UI scale changes the pane's logical width without changing the
      // physical viewport used by media queries. The form must stack from its
      // actual container width and remain wholly visible.
      const previousScaleStyle = await page.evaluate(() => ({
        zoom: document.documentElement.style.zoom,
        inv: document.documentElement.style.getPropertyValue("--ui-scale-inv"),
      }));
      const measureManualLayout = async (width, zoom, inv) => {
        await page.setViewport({ width, height: 760 });
        return page.evaluate(async ({ zoomValue, inverse }) => {
          const root = document.documentElement;
          if (zoomValue === 1) root.style.removeProperty("zoom");
          else root.style.zoom = String(zoomValue);
          root.style.setProperty("--ui-scale-inv", String(inverse));
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const form = document.querySelector("#wakeNewTask");
          const actions = document.querySelector(".wake-new-actions");
          const pane = document.querySelector(".wake-panes");
          const day = document.querySelector(".wake-day");
          const columns = getComputedStyle(form).gridTemplateColumns
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          return {
            columns: columns.length,
            formRight: Math.round(form.getBoundingClientRect().right),
            actionsRight: Math.round(actions.getBoundingClientRect().right),
            paneRight: Math.round(pane.getBoundingClientRect().right),
            dayRight: Math.round(day.getBoundingClientRect().right),
            viewport: window.innerWidth,
          };
        }, { zoomValue: zoom, inverse: inv });
      };
      const scaledManualLayout = await measureManualLayout(1100, 1.25, 0.8);
      const narrowManualLayout = await measureManualLayout(930, 1, 1);
      const layoutFitsCard = (layout) => {
        const clipRight = Math.min(layout.paneRight, layout.dayRight);
        return (
          layout.columns === 1 &&
          layout.formRight <= clipRight + 1 &&
          layout.actionsRight <= clipRight + 1
        );
      };
      record(
        "wake: New Task stacks inside its card when narrow or UI-scaled",
        layoutFitsCard(scaledManualLayout) && layoutFitsCard(narrowManualLayout),
        JSON.stringify({ scaledManualLayout, narrowManualLayout }),
      );
      await page.evaluate((previous) => {
        const root = document.documentElement;
        if (previous.zoom) root.style.zoom = previous.zoom;
        else root.style.removeProperty("zoom");
        if (previous.inv) root.style.setProperty("--ui-scale-inv", previous.inv);
        else root.style.removeProperty("--ui-scale-inv");
      }, previousScaleStyle);
      await page.setViewport({ width: 1440, height: 900 });

      const cancelledName = "jk, send wxyz manual task";
      await page.keyboard.type(cancelledName);
      const typedManualName = await page.evaluate(() => ({
        value: document.querySelector("#wakeNewTaskName")?.value || "",
        modalOpen: document.querySelector("#wakeView")?.hidden === false,
        formOpen: document.querySelector("#wakeNewTask")?.hidden === false,
      }));
      record(
        "wake: n opens New Task and its Name owns j/k, verbs, and comma",
        typedManualName.value === cancelledName &&
          typedManualName.modalOpen &&
          typedManualName.formOpen,
        JSON.stringify(typedManualName),
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () =>
          document.querySelector("#wakeNewTask")?.hidden === true &&
          document.querySelector("#wakeView")?.hidden === false &&
          document.activeElement === document.querySelector("#wakeClose"),
        { timeout: 5000 },
      );
      const selectedWorkspaceBeforeWakeKey = await page.evaluate(
        () => document.querySelector("#tree .workspace-row.selected")?.dataset.workspaceKey || null,
      );
      await page.keyboard.press("j");
      const selectedWorkspaceAfterWakeKey = await page.evaluate(
        () => document.querySelector("#tree .workspace-row.selected")?.dataset.workspaceKey || null,
      );
      const cancelledManual = await page.evaluate(async (title) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        const surface = document.querySelector("#wakeDaySurface");
        const stateLine = document.querySelector("#wakeStateLine");
        const footer = document.querySelector(".wake-foot");
        return {
          exists: (snapshot.tasks || []).some((task) => task.title === title),
          modalOpen: document.querySelector("#wakeView")?.hidden === false,
          rows: [
            getComputedStyle(surface).gridRowStart,
            getComputedStyle(stateLine).gridRowStart,
            getComputedStyle(footer).gridRowStart,
          ],
          surfaceHeight: Math.round(surface.getBoundingClientRect().height),
          stateHeight: Math.round(stateLine.getBoundingClientRect().height),
        };
      }, cancelledName);
      record(
        "wake: Escape cancels New Task, keeps focus in WAKE, and yields list keys",
        !cancelledManual.exists &&
          cancelledManual.modalOpen &&
          selectedWorkspaceAfterWakeKey === selectedWorkspaceBeforeWakeKey,
        JSON.stringify(cancelledManual),
      );
      record(
        "wake: hidden New Task leaves the task list in the flexible grid row",
        cancelledManual.rows.join(",") === "3,4,5" &&
          cancelledManual.surfaceHeight > 100 &&
          cancelledManual.stateHeight < 50,
        JSON.stringify(cancelledManual),
      );

      // Blank Wake is the zero-friction path: one manual task in Tray. Press
      // Enter twice while the first request is pending; the stable commandId +
      // submitting guard must still produce exactly one task.
      const trayTitle = "manual tray task";
      await page.keyboard.press("n");
      await page.waitForFunction(
        () => document.activeElement === document.querySelector("#wakeNewTaskName"),
        { timeout: 5000 },
      );
      await page.keyboard.type(trayTitle);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        async (title) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return (
            (snapshot.tasks || []).filter((task) => task.title === title).length === 1 &&
            document.querySelector("#wakeNewTask")?.hidden === true
          );
        },
        { timeout: 8000 },
        trayTitle,
      );
      // Deterministically exercise the loopback race: the trailing Enter lands
      // after the form has closed and the new row is selected. It must be
      // swallowed instead of immediately picking Tray → Today.
      await page.keyboard.press("Enter");
      await new Promise((resolve) => setTimeout(resolve, 80));
      const trayCapture = await page.evaluate(async (title) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        const matches = (snapshot.tasks || []).filter((task) => task.title === title);
        return {
          id: matches[0]?.id || null,
          count: matches.length,
          state: matches[0]?.state || null,
          source: matches[0]?.source || null,
          activeId: document.activeElement?.id || "",
          selected:
            document.querySelector("#wakeDaySurface .wake-row.selected .nm")
              ?.textContent || "",
        };
      }, trayTitle);
      record(
        "wake: blank Wake creates exactly one selected manual Tray task",
        trayCapture.count === 1 &&
          trayCapture.state === "tray" &&
          trayCapture.source === "manual" &&
          trayCapture.activeId === "wakeClose" &&
          trayCapture.selected.includes(trayTitle),
        JSON.stringify(trayCapture),
      );

      // A supplied Wake uses the exact same parser/preview as normal s/w/y and
      // is born asleep atomically (the task channel never shows a transient Tray
      // version). Tab is the intended Name -> Wake path.
      const asleepTitle = "manual scheduled task";
      await page.keyboard.press("n");
      await page.waitForFunction(
        () => document.activeElement === document.querySelector("#wakeNewTaskName"),
        { timeout: 5000 },
      );
      await page.keyboard.type(asleepTitle);
      await page.keyboard.press("Tab");
      const wakeFieldFocused = await page.evaluate(
        () => document.activeElement === document.querySelector("#wakeNewTaskWake"),
      );
      await page.keyboard.type("1mo 2d 3h");
      await page.waitForFunction(
        () => {
          const preview = document.querySelector("#wakeNewWhenPreview")?.textContent || "";
          return preview.startsWith("→ ") && !preview.includes("?");
        },
        { timeout: 5000 },
      );
      const manualWakePreview = await page.evaluate(() => ({
        value: document.querySelector("#wakeNewTaskWake")?.value || "",
        preview: document.querySelector("#wakeNewWhenPreview")?.textContent || "",
      }));
      record(
        "wake: optional Wake accepts Tab focus and previews the shared month combo",
        wakeFieldFocused &&
          manualWakePreview.value === "1mo 2d 3h" &&
          manualWakePreview.preview.startsWith("→ ") &&
          !manualWakePreview.preview.includes("?"),
        JSON.stringify(manualWakePreview),
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        async (title) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return (
            (snapshot.tasks || []).some(
              (task) => task.title === title && task.state === "asleep",
            ) && document.querySelector("#wakeNewTask")?.hidden === true
          );
        },
        { timeout: 8000 },
        asleepTitle,
      );
      const asleepCapture = await page.evaluate(async (title) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        const task = (snapshot.tasks || []).find((candidate) => candidate.title === title);
        return {
          id: task?.id || null,
          state: task?.state || null,
          comboDays: task?.trigger?.date
            ? Math.round((task.trigger.date - Date.now()) / (24 * 3600e3))
            : null,
          selected:
            document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
              ?.textContent || "",
        };
      }, asleepTitle);
      record(
        "wake: supplied Wake creates one selected asleep task at the parsed time",
        asleepCapture.state === "asleep" &&
          asleepCapture.comboDays >= 30 &&
          asleepCapture.comboDays <= 34 &&
          asleepCapture.selected.includes(asleepTitle),
        JSON.stringify(asleepCapture),
      );

      // Plain n was reassigned from nudge to New Task. Keep the existing action
      // on Shift+N and prove the physical-key normalization actually dispatches it.
      const nudgeFixture = await page.evaluate(async () => {
        const post = async (path, body) => {
          const response = await fetch(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return response.json();
        };
        const captured = await post("/api/tasks/capture", {
          title: "manual nudge shortcut fixture",
        });
        await post("/api/tasks/wait", {
          id: captured.id,
          who: "smoke",
          backstop: Date.now() + 150,
        });
        await new Promise((resolve) => setTimeout(resolve, 220));
        await post("/api/tasks/_test/sweep", {});
        return { id: captured.id, title: "manual nudge shortcut fixture" };
      });
      await page.waitForFunction(
        async (id) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          const task = (snapshot.tasks || []).find((candidate) => candidate.id === id);
          return task?.state === "tray" && task.needsNudge === true;
        },
        { timeout: 5000 },
        nudgeFixture.id,
      );
      await page.evaluate((title) => {
        const row = [...document.querySelectorAll("#wakeDaySurface .wake-row")].find(
          (candidate) => candidate.querySelector(".nm")?.textContent.includes(title),
        );
        row?.click();
      }, nudgeFixture.title);
      await page.keyboard.down("Shift");
      await page.keyboard.press("n");
      await page.keyboard.up("Shift");
      await page.waitForFunction(
        async (id) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          const task = (snapshot.tasks || []).find((candidate) => candidate.id === id);
          return task?.state === "waiting" && task.nudgeCount === 1;
        },
        { timeout: 5000 },
        nudgeFixture.id,
      );
      record("wake: Shift+N preserves nudge while plain n opens New Task", true);

      // Leave the rest of the WAKE smoke's selection/ledger fixtures unchanged.
      await page.evaluate(async (ids) => {
        await Promise.all(
          ids.filter(Boolean).map((id) =>
            fetch("/api/tasks/done", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id }),
            }),
          ),
        );
      }, [trayCapture.id, asleepCapture.id, nudgeFixture.id]);
      await page.waitForFunction(
        async (ids) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return ids.every((id) => !(snapshot.tasks || []).some((task) => task.id === id));
        },
        { timeout: 8000 },
        [trayCapture.id, asleepCapture.id, nudgeFixture.id],
      );
      await page.click("#wakeClose");
      await page.waitForFunction(
        "document.querySelector('#wakeView')?.hidden === true",
        { timeout: 5000 },
      );

      // Source-context normal-mode bridge: target a REAL live terminal, with an
      // older decoy hot loop ahead of it. This makes the selection assertions
      // non-vacuous — a positional daySel=0 implementation would act on the
      // decoy instead of the active terminal's exact `hot:<terminalId>` task.
      const terminalContext = await page.evaluate(() => {
        const workspace = window.__workspaces.list().find((candidate) =>
          (candidate.items || []).some(
            (item) => item.type === "terminal" && item.ref?.terminalId,
          ),
        );
        const item = (workspace?.items || []).find(
          (candidate) => candidate.type === "terminal" && candidate.ref?.terminalId,
        );
        if (workspace?.id) {
          document.querySelector(
            `.workspace-row[data-workspace-key="${CSS.escape(workspace.id)}"]`,
          )?.click();
        }
        return {
          workspaceId: workspace?.id || null,
          terminalId: item?.ref?.terminalId || null,
        };
      });
      if (!terminalContext.workspaceId || !terminalContext.terminalId) {
        throw new Error(`no live terminal context: ${JSON.stringify(terminalContext)}`);
      }
      await page.waitForFunction(
        (terminalId) => window.__terminalViews?.has(terminalId),
        { timeout: 8000 },
        terminalContext.terminalId,
      );

      const focusContextTerminal = async () => {
        const found = await page.evaluate((terminalId) => {
          const view = window.__terminalViews?.get(terminalId);
          if (!view) return false;
          view.wrapper.click();
          view.terminal.focus();
          return true;
        }, terminalContext.terminalId);
        if (!found) throw new Error(`terminal view disappeared: ${terminalContext.terminalId}`);
        // Escape from either terminal mode deterministically lands on the
        // keyboard sink in NORMAL mode, where raw d/s/q are source-context keys.
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          (terminalId) => {
            const view = window.__terminalViews?.get(terminalId);
            return window.__terminals?.().vimMode === "normal" &&
              view?.wrapper.classList.contains("window-focused") &&
              document.activeElement === document.querySelector("#keyboardSink");
          },
          { timeout: 5000 },
          terminalContext.terminalId,
        );
      };
      await focusContextTerminal();

      const contextTasks = await page.evaluate(async (terminalId) => {
        const signal = async (body) => {
          const response = await fetch("/api/tasks/_test/hot-signal", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          const json = await response.json();
          if (!response.ok || !json.result?.id) {
            throw new Error(`hot-signal failed: ${response.status} ${JSON.stringify(json)}`);
          }
          return json.result.id;
        };
        const decoyId = await signal({
          terminalId: "SMOKE-CONTEXT-DECOY",
          type: "completion",
          title: "wake context decoy",
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        const targetId = await signal({
          terminalId,
          type: "completion",
          title: "wake context terminal target",
        });
        return { decoyId, targetId };
      }, terminalContext.terminalId);
      if (
        !contextTasks.decoyId ||
        !contextTasks.targetId ||
        contextTasks.decoyId === contextTasks.targetId
      ) {
        throw new Error(`bad terminal context tasks: ${JSON.stringify(contextTasks)}`);
      }
      await page.waitForFunction(
        () => {
          const text = document.querySelector("#wakeStrip")?.innerText || "";
          return text.includes("wake context decoy") &&
            text.includes("wake context terminal target");
        },
        { timeout: 8000 },
      );

      // Raw `s` opens the inline sleep editor on the active terminal's task,
      // even though the older decoy occupies the first day-row position.
      await page.keyboard.press("s");
      await page.waitForFunction(
        () => {
          const view = document.querySelector("#wakeView");
          const input = document.querySelector("#wakeDurInput");
          return view?.hidden === false &&
            view.querySelector(".wake-row.selected .nm")?.textContent.includes(
              "wake context terminal target",
            ) &&
            input &&
            document.activeElement === input;
        },
        { timeout: 5000 },
      );
      const contextSleepOpen = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#wakeDaySurface .wake-row")];
        const selectedIndex = rows.findIndex((row) => row.classList.contains("selected"));
        const decoyIndex = rows.findIndex((row) =>
          row.querySelector(".nm")?.textContent.includes("wake context decoy")
        );
        return {
          selectedIndex,
          decoyIndex,
          selectedText: rows[selectedIndex]?.querySelector(".nm")?.textContent || "",
          inputFocused: document.activeElement === document.querySelector("#wakeDurInput"),
        };
      });
      record(
        "wake: terminal-context s opens sleep on the exact task after a decoy",
        contextSleepOpen.decoyIndex >= 0 &&
          contextSleepOpen.selectedIndex > contextSleepOpen.decoyIndex &&
          contextSleepOpen.selectedText.includes("wake context terminal target") &&
          contextSleepOpen.inputFocused,
        JSON.stringify(contextSleepOpen),
      );

      await page.keyboard.type("1d");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        async ({ targetId, targetTitle }) => {
          const response = await fetch("/api/tasks");
          const snapshot = await response.json();
          const target = (snapshot.tasks || []).find((task) => task.id === targetId);
          const selected = document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm");
          return target?.state === "asleep" &&
            document.querySelector("#wakeView .wake-ledger")?.classList.contains("focused") &&
            selected?.textContent.includes(targetTitle);
        },
        { timeout: 8000 },
        {
          targetId: contextTasks.targetId,
          targetTitle: "wake context terminal target",
        },
      );
      const contextSlept = await page.evaluate(async ({ targetId, decoyId }) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        const target = (snapshot.tasks || []).find((task) => task.id === targetId);
        const decoy = (snapshot.tasks || []).find((task) => task.id === decoyId);
        return {
          targetState: target?.state || null,
          decoyState: decoy?.state || null,
          ledgerFocused: document.querySelector("#wakeView .wake-ledger")
            ?.classList.contains("focused"),
          selectedText:
            document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
              ?.textContent || "",
        };
      }, contextTasks);
      record(
        "wake: terminal-context sleep moves only its task into the selected ledger row",
        contextSlept.targetState === "asleep" &&
          contextSlept.decoyState === "open" &&
          contextSlept.ledgerFocused &&
          contextSlept.selectedText.includes("wake context terminal target"),
        JSON.stringify(contextSlept),
      );

      // Close directly (Escape first returns a focused ledger to the day pane),
      // restore the same terminal context, and prove raw `q` reopens the dormant
      // task selected in the ledger.
      await page.click("#wakeClose");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });
      await focusContextTerminal();
      await page.keyboard.press("q");
      await page.waitForFunction(
        () => document.querySelector("#wakeView")?.hidden === false &&
          document.querySelector("#wakeView .wake-ledger")?.classList.contains("focused") &&
          document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
            ?.textContent.includes("wake context terminal target"),
        { timeout: 5000 },
      );
      const contextQ = await page.evaluate(() => ({
        ledgerFocused: document.querySelector("#wakeView .wake-ledger")
          ?.classList.contains("focused"),
        selectedText:
          document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
            ?.textContent || "",
        durationOpen: Boolean(document.querySelector("#wakeDurInput")),
      }));
      record(
        "wake: terminal-context q opens the ledger with that event selected",
        contextQ.ledgerFocused &&
          contextQ.selectedText.includes("wake context terminal target") &&
          !contextQ.durationOpen,
        JSON.stringify(contextQ),
      );

      // Raw `d` never finishes a dormant task from its source: the slept target
      // stays asleep and no done command is sent.
      await page.click("#wakeClose");
      await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });
      await focusContextTerminal();
      const dormantDonePosts = [];
      const recordDormantDonePost = (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/tasks/done") {
          dormantDonePosts.push(request.postData() || "");
        }
      };
      page.on("request", recordDormantDonePost);
      await page.keyboard.press("d");
      await page.waitForFunction(
        () => (document.querySelector("#status")?.textContent || "").includes("still asleep"),
        { timeout: 5000 },
      );
      const contextDormantD = await page.evaluate(async ({ targetId, decoyId }) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        return {
          targetState:
            (snapshot.tasks || []).find((task) => task.id === targetId)?.state || null,
          decoyState:
            (snapshot.tasks || []).find((task) => task.id === decoyId)?.state || null,
          modalHidden: document.querySelector("#wakeView")?.hidden,
        };
      }, contextTasks);
      page.off("request", recordDormantDonePost);
      record(
        "wake: terminal-context d leaves a dormant event asleep",
        contextDormantD.targetState === "asleep" &&
          contextDormantD.decoyState === "open" &&
          contextDormantD.modalHidden &&
          dormantDonePosts.length === 0,
        JSON.stringify({ ...contextDormantD, donePosts: dormantDonePosts }),
      );

      // Woken back to hot, the same raw `d` resolves the exact task without
      // removing the decoy or closing the terminal window.
      await page.evaluate(async (targetId) => {
        const response = await fetch("/api/tasks/wake", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: targetId }),
        });
        if (!response.ok) throw new Error(`task wake failed (${response.status})`);
      }, contextTasks.targetId);
      // The slept target was already listed under Sleeping; wait for its HOT row.
      await page.waitForFunction(
        () => [...document.querySelectorAll("#wakeStrip .wake-strip-hot-row")]
          .some((row) => row.innerText.includes("wake context terminal target")),
        { timeout: 8000 },
      );
      await focusContextTerminal();
      const terminalCountBeforeDone = await page.evaluate(
        () => window.__terminalViews?.size || 0,
      );
      await page.keyboard.press("d");
      await page.waitForFunction(
        async ({ targetId, decoyId }) => {
          const response = await fetch("/api/tasks");
          const snapshot = await response.json();
          return !(snapshot.tasks || []).some((task) => task.id === targetId) &&
            (snapshot.tasks || []).some(
              (task) => task.id === decoyId && task.state === "open",
            );
        },
        { timeout: 8000 },
        contextTasks,
      );
      const contextDone = await page.evaluate(async ({ terminalId, targetId, decoyId }) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        const view = window.__terminalViews?.get(terminalId);
        return {
          targetPresent: (snapshot.tasks || []).some((task) => task.id === targetId),
          decoyState:
            (snapshot.tasks || []).find((task) => task.id === decoyId)?.state || null,
          terminalPresent: Boolean(view),
          terminalFocused: view?.wrapper.classList.contains("window-focused") || false,
          terminalCount: window.__terminalViews?.size || 0,
          modalHidden: document.querySelector("#wakeView")?.hidden,
        };
      }, { terminalId: terminalContext.terminalId, ...contextTasks });
      record(
        "wake: terminal-context d marks only that event done and keeps the terminal",
        !contextDone.targetPresent &&
          contextDone.decoyState === "open" &&
          contextDone.terminalPresent &&
          contextDone.terminalFocused &&
          contextDone.terminalCount === terminalCountBeforeDone &&
          contextDone.modalHidden,
        JSON.stringify(contextDone),
      );

      // With NO existing hot task, raw `s` creates a terminal sleep draft. It is
      // deliberately Wake-only: identity/title/type come from the server's real
      // terminal, while the user supplies just the time. First prove Escape
      // creates nothing, then submit and verify the canonical hot entity is
      // born asleep.
      const terminalSleepExpected = await page.evaluate(async (terminalId) => {
        const terminalPayload = await fetch("/api/terminals").then((response) =>
          response.json()
        );
        const terminal = (terminalPayload.terminals || []).find(
          (candidate) => candidate.id === terminalId,
        );
        const workspace = window.__workspaces.list().find((candidate) =>
          (candidate.items || []).some(
            (item) => item.type === "terminal" && item.ref?.terminalId === terminalId,
          ),
        );
        const terminalItems = (workspace?.items || []).filter(
          (item) => item.type === "terminal",
        );
        const ownItem = terminalItems.find(
          (item) => item.ref?.terminalId === terminalId,
        );
        let where = workspace?.name || null;
        if (where) {
          let own = ownItem?.title || "";
          if (!own && terminalItems.length > 1) {
            const cwd = terminal?.cwd?.split("/").filter(Boolean).at(-1) || "";
            let startedAt = "";
            if (terminal?.createdAt) {
              const started = new Date(terminal.createdAt);
              startedAt = `${String(started.getHours()).padStart(2, "0")}:${String(
                started.getMinutes(),
              ).padStart(2, "0")}`;
            }
            own = [cwd, startedAt].filter(Boolean).join(" · ");
          }
          if (own) where += ` › ${own}`;
        }
        if (!where && terminal?.cwd) {
          where = terminal.cwd.split("/").filter(Boolean).at(-1) || null;
        }
        if (!where) where = "terminal";
        return terminal?.activity?.kind
          ? `${terminal.activity.kind} · ${where}`
          : where;
      }, terminalContext.terminalId);
      const terminalSleepId = `hot:${terminalContext.terminalId}`;

      await focusContextTerminal();
      await page.keyboard.press("s");
      await page.waitForFunction(
        () => {
          const view = document.querySelector("#wakeView");
          const form = document.querySelector("#wakeNewTask");
          const input = document.querySelector("#wakeNewTaskWake");
          return view?.hidden === false &&
            form?.hidden === false &&
            form.classList.contains("terminal-sleep") &&
            document.activeElement === input;
        },
        { timeout: 5000 },
      );
      const terminalSleepDraft = await page.evaluate(() => ({
        heading: document.querySelector("#wakeNewTaskHeading")?.textContent || "",
        nameHidden: document.querySelector("#wakeNewTaskNameField")?.hidden,
        nameDisabled: document.querySelector("#wakeNewTaskName")?.disabled,
        wakeLabel: document.querySelector("#wakeNewTaskWakeLabel")?.textContent || "",
        wakeRequired: document.querySelector("#wakeNewTaskWake")?.required,
        inputFocused:
          document.activeElement === document.querySelector("#wakeNewTaskWake"),
      }));
      await page.setViewport({ width: 930, height: 900 });
      const terminalSleepNarrowLayout = await page.evaluate(async () => {
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        const form = document.querySelector("#wakeNewTask");
        const actions = document.querySelector(".wake-new-actions");
        const pane = document.querySelector(".wake-panes");
        const columns = getComputedStyle(form).gridTemplateColumns
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        return {
          columns: columns.length,
          formRight: Math.round(form.getBoundingClientRect().right),
          actionsRight: Math.round(actions.getBoundingClientRect().right),
          paneRight: Math.round(pane.getBoundingClientRect().right),
        };
      });
      await page.setViewport({ width: 1440, height: 900 });
      await page.focus("#wakeNewTaskWake");
      record(
        "wake: terminal-context s without an event opens a time-only sleep draft",
        terminalSleepDraft.heading === "Sleep terminal event" &&
          terminalSleepDraft.nameHidden === true &&
          terminalSleepDraft.nameDisabled === true &&
          terminalSleepDraft.wakeLabel.trim() === "Sleep time" &&
          terminalSleepDraft.wakeRequired === true &&
          terminalSleepDraft.inputFocused &&
          terminalSleepNarrowLayout.columns === 1 &&
          terminalSleepNarrowLayout.formRight <= terminalSleepNarrowLayout.paneRight + 1 &&
          terminalSleepNarrowLayout.actionsRight <= terminalSleepNarrowLayout.paneRight + 1,
        JSON.stringify({ terminalSleepDraft, terminalSleepNarrowLayout }),
      );

      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () => document.querySelector("#wakeNewTask")?.hidden === true,
        { timeout: 5000 },
      );
      const terminalSleepAfterCancel = await page.evaluate(async (taskId) => {
        const snapshot = await fetch("/api/tasks").then((response) => response.json());
        return {
          exists: (snapshot.tasks || []).some((task) => task.id === taskId),
          modalOpen: document.querySelector("#wakeView")?.hidden === false,
        };
      }, terminalSleepId);
      record(
        "wake: canceling the terminal sleep draft creates no event",
        terminalSleepAfterCancel.exists === false &&
          terminalSleepAfterCancel.modalOpen === true,
        JSON.stringify(terminalSleepAfterCancel),
      );
      await page.click("#wakeClose");
      await page.waitForFunction(
        "document.querySelector('#wakeView')?.hidden === true",
        { timeout: 5000 },
      );

      const terminalSleepStartedAt = Date.now();
      await focusContextTerminal();
      await page.keyboard.press("s");
      await page.waitForFunction(
        () => document.activeElement === document.querySelector("#wakeNewTaskWake"),
        { timeout: 5000 },
      );
      await page.keyboard.type("17m");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        async ({ taskId, expectedTitle }) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          const task = (snapshot.tasks || []).find((candidate) => candidate.id === taskId);
          const selected = document.querySelector(
            "#wakeLedgerScroll .wake-lrow.selected .nm",
          );
          return task?.state === "asleep" &&
            task.title === expectedTitle &&
            document.querySelector("#wakeView .wake-ledger")?.classList.contains(
              "focused",
            ) &&
            selected?.textContent.includes(expectedTitle);
        },
        { timeout: 8000 },
        { taskId: terminalSleepId, expectedTitle: terminalSleepExpected },
      );
      const terminalSleepCreated = await page.evaluate(
        async ({ taskId, terminalId, expectedTitle, startedAt }) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          const task = (snapshot.tasks || []).find((candidate) => candidate.id === taskId);
          const invariants = await fetch("/api/tasks/_test/invariants").then((response) =>
            response.json()
          );
          return {
            id: task?.id || null,
            title: task?.title || null,
            source: task?.source || null,
            sourceRef: task?.sourceRef || null,
            lane: task?.lane || null,
            state: task?.state || null,
            hotType: task?.hotType || null,
            hotClear: task?.hotClear || null,
            wakeDelayMs: (task?.trigger?.date || 0) - startedAt,
            expectedTitle,
            selectedText:
              document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")
                ?.textContent || "",
            inHotStrip: Boolean(
              document.querySelector(
                `#wakeStrip .wake-strip-row[data-term="${CSS.escape(terminalId)}"]`,
              ),
            ),
            inSleeping: [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
              .some((row) => row.dataset.taskId === taskId && !row.hasAttribute("data-term")),
            violations: invariants.violations || [],
          };
        },
        {
          taskId: terminalSleepId,
          terminalId: terminalContext.terminalId,
          expectedTitle: terminalSleepExpected,
          startedAt: terminalSleepStartedAt,
        },
      );
      record(
        "wake: terminal sleep is the same named hot event, created directly asleep (listed under Sleeping)",
        terminalSleepCreated.id === terminalSleepId &&
          terminalSleepCreated.title === terminalSleepExpected &&
          terminalSleepCreated.source === "agent" &&
          terminalSleepCreated.sourceRef?.source === "agent" &&
          terminalSleepCreated.sourceRef?.key === terminalContext.terminalId &&
          terminalSleepCreated.lane === "hot" &&
          terminalSleepCreated.state === "asleep" &&
          terminalSleepCreated.hotType === "completion" &&
          terminalSleepCreated.hotClear === "manual" &&
          terminalSleepCreated.wakeDelayMs >= 16 * 60_000 &&
          terminalSleepCreated.wakeDelayMs <= 18 * 60_000 &&
          terminalSleepCreated.selectedText.includes(terminalSleepExpected) &&
          terminalSleepCreated.inHotStrip === false &&
          terminalSleepCreated.inSleeping === true &&
          terminalSleepCreated.violations.length === 0,
        JSON.stringify(terminalSleepCreated),
      );

      await page.evaluate(async (taskId) => {
        await fetch("/api/tasks/done", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: taskId }),
        });
      }, terminalSleepId);
      await page.waitForFunction(
        async (taskId) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return !(snapshot.tasks || []).some((task) => task.id === taskId);
        },
        { timeout: 8000 },
        terminalSleepId,
      );
      await page.click("#wakeClose");
      await page.waitForFunction(
        "document.querySelector('#wakeView')?.hidden === true",
        { timeout: 5000 },
      );

      // Strict spool recovery can finish after this already-connected page got
      // its initial snapshot. Pin the harder split-commit shape: the task first
      // arrives as an ordinary open delta, then an equal-episode replay repairs
      // its recovered marker. That second delta must populate the id@birth
      // ledger even though the task was already open, or a reconnect snapshot
      // will pulse the identical recovery again.
      const recoveredDeltaId = "hot:recovered-delta-smoke";
      const recoveredDeltaEpisode = await page.evaluate(async (taskId) => {
        localStorage.removeItem("wake:pulsedRecovered");
        const terminalId = taskId.slice("hot:".length);
        const episodeTs = Date.now();
        const arrived = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            window.removeEventListener("wake:task-delta", onDelta);
            reject(new Error("initial recovered-delta fixture did not arrive"));
          }, 5000);
          const onDelta = (event) => {
            if (event.detail?.task?.id !== taskId) return;
            clearTimeout(timeout);
            window.removeEventListener("wake:task-delta", onDelta);
            resolve();
          };
          window.addEventListener("wake:task-delta", onDelta);
        });
        await fetch("/api/tasks/_test/hot-signal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            terminalId,
            type: "completion",
            title: "recovered delta smoke",
            recoveredPulse: false,
            episodeTs,
          }),
        });
        await arrived;
        return episodeTs;
      }, recoveredDeltaId);
      await page.evaluate(async ({ taskId, episodeTs }) => {
        await fetch("/api/tasks/_test/hot-signal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            terminalId: taskId.slice("hot:".length),
            type: "completion",
            title: "recovered delta smoke",
            recoveredPulse: true,
            episodeTs,
          }),
        });
      }, { taskId: recoveredDeltaId, episodeTs: recoveredDeltaEpisode });
      await page.waitForFunction(
        (id) => {
          const seen = JSON.parse(
            localStorage.getItem("wake:pulsedRecovered") || "[]",
          );
          return seen.some((key) => key.startsWith(`${id}@`));
        },
        { timeout: 8000 },
        recoveredDeltaId,
      );
      const recoveredDeltaLedger = await page.evaluate((id) => {
        const seen = JSON.parse(
          localStorage.getItem("wake:pulsedRecovered") || "[]",
        );
        return seen.filter((key) => key.startsWith(`${id}@`));
      }, recoveredDeltaId);
      record(
        "wake: an existing-loop recovery marker delta records its reconnect pulse ledger",
        recoveredDeltaLedger.length === 1,
        JSON.stringify(recoveredDeltaLedger),
      );
      await page.evaluate(async (id) => {
        await fetch("/api/tasks/done", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id }),
        });
      }, recoveredDeltaId);

      // A hot row must visit the terminal it NAMES without changing the user's
      // master/stack layout. Non-vacuous by construction: choose the target from
      // the STACK and leave a different terminal active. This catches both the
      // original no-op (target id ignored) and the later over-correction that
      // targeted correctly by promoting the terminal into the master pane.
      const targetingFixture = await page.evaluate(() => {
        const poolIds = [...(window.__terminalViews?.keys() || [])];
        const targetTerm = poolIds.findLast(
          (id) => window.__terminalViews.get(id)?.wrapper.parentElement?.id === "terminalWindows",
        );
        return {
          targetTerm: targetTerm || null,
          siblingTerm: poolIds.find((id) => id !== targetTerm) || null,
        };
      });
      if (targetingFixture.targetTerm && targetingFixture.siblingTerm) {
        const { targetTerm, siblingTerm } = targetingFixture;
        await page.evaluate((id) => {
          const view = window.__terminalViews.get(id);
          view.wrapper.click();
          view.terminal.focus();
        }, siblingTerm);
        await page.waitForFunction(
          (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
          { timeout: 5000 },
          siblingTerm,
        );
        const targetTaskId = await page.evaluate(async (terminalId) => {
          const response = await fetch("/api/tasks/_test/hot-signal", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              terminalId,
              type: "completion",
              title: "smoke hot targeting",
            }),
          });
          return (await response.json()).result?.id || null;
        }, targetTerm);
        await page.waitForFunction(
          (id) => Boolean(document.querySelector(`#wakeStrip .wake-strip-row[data-term="${id}"]`)),
          { timeout: 8000 },
          targetTerm,
        );
        const before = await page.evaluate((id) => {
          const windowKey = (element) => {
            if (!element) return null;
            if (element.dataset.terminalId) return `terminal:${element.dataset.terminalId}`;
            if (element.dataset.fileId) return `file:${element.dataset.fileId}`;
            return null;
          };
          const windowsIn = (selector) =>
            [...document.querySelector(selector).children]
              .filter((element) => element.matches(".terminal-window, .file-window"))
              .map(windowKey);
          const view = window.__terminalViews.get(id);
          return {
            activeWindow: window.__terminals().activeWindow,
            master: windowsIn("#masterRegion"),
            stack: windowsIn("#terminalWindows"),
            targetParent: view?.wrapper.parentElement?.id || null,
          };
        }, targetTerm);
        await page.click(`#wakeStrip .wake-strip-row[data-term="${targetTerm}"]`);
        let targeting;
        try {
          await page.waitForFunction(
            (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
            { timeout: 8000 },
            targetTerm,
          );
        } catch { /* fall through to the recorded diagnostic below */ }
        targeting = await page.evaluate((id) => {
          const snapshot = window.__terminals();
          const view = window.__terminalViews.get(id);
          const windowKey = (element) => {
            if (!element) return null;
            if (element.dataset.terminalId) return `terminal:${element.dataset.terminalId}`;
            if (element.dataset.fileId) return `file:${element.dataset.fileId}`;
            return null;
          };
          const windowsIn = (selector) =>
            [...document.querySelector(selector).children]
              .filter((element) => element.matches(".terminal-window, .file-window"))
              .map(windowKey);
          return {
            activeWindow: snapshot.activeWindow,
            focused: view?.wrapper.classList.contains("window-focused") || false,
            master: windowsIn("#masterRegion"),
            stack: windowsIn("#terminalWindows"),
            targetParent: view?.wrapper.parentElement?.id || null,
          };
        }, targetTerm);
        const layoutPreserved =
          JSON.stringify(targeting.master) === JSON.stringify(before.master) &&
          JSON.stringify(targeting.stack) === JSON.stringify(before.stack);
        record(
          "wake: clicking a hot row focuses its stacked terminal without changing layout",
          before.activeWindow === `terminal:${siblingTerm.slice(0, 8)}` &&
            before.targetParent === "terminalWindows" &&
            targeting.activeWindow === `terminal:${targetTerm.slice(0, 8)}` &&
            targeting.focused &&
            targeting.targetParent === "terminalWindows" &&
            layoutPreserved,
          JSON.stringify({ before, targeting }),
        );
        // ,y walks the hot lane (every surface but the requests page). Non-vacuous
        // by construction: the walk starts on the loop just visited by the click
        // above, and the OLDEST loop in hot order is the decoy whose terminal does
        // not exist — so a "jump to the top of the lane" or a "don't skip dead
        // loops" implementation lands somewhere else (or nowhere at all).
        const nextHotTaskId = await page.evaluate(async (terminalId) => {
          const response = await fetch("/api/tasks/_test/hot-signal", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              terminalId,
              type: "completion",
              title: "smoke hot next",
            }),
          });
          return (await response.json()).result?.id || null;
        }, siblingTerm);
        await page.waitForFunction(
          (id) => Boolean(document.querySelector(`#wakeStrip .wake-strip-row[data-term="${id}"]`)),
          { timeout: 8000 },
          siblingTerm,
        );
        // The ring marks the loop you're currently on. Read it off the strip at
        // each step of the walk: it has to MOVE with the walk and stay singular
        // (the dead decoy and the loop you just left must not keep it).
        const stripRing = () =>
          page.evaluate(() => {
            const paint = (element) => {
              if (!element) return null;
              const style = getComputedStyle(element);
              return {
                border: style.borderTopColor,
                bg: style.backgroundColor,
                shadow: style.boxShadow,
              };
            };
            const current = document.querySelector("#wakeStrip .wake-strip-row.current");
            const plain = document.querySelector("#wakeStrip .wake-strip-row:not(.current)");
            return {
              term: current?.dataset.term || null,
              count: document.querySelectorAll("#wakeStrip .wake-strip-row.current").length,
              // The class landing means nothing if the rule doesn't paint: prove
              // the ring renders differently from a plain hot row right here.
              ring: paint(current),
              plain: paint(plain),
            };
          });
        let hotWalk = { first: null, wrapped: null };
        try {
          await bareCommand("y");
          await page.waitForFunction(
            (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
            { timeout: 8000 },
            siblingTerm,
          );
          hotWalk.first = await page.evaluate(() => window.__terminals().activeWindow);
          hotWalk.ringFirst = await stripRing();
          // A second press wraps past the end of the lane — and past the dead decoy
          // sitting ahead of the first loop — back to the other live loop.
          await bareCommand("y");
          await page.waitForFunction(
            (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
            { timeout: 8000 },
            targetTerm,
          );
          hotWalk.wrapped = await page.evaluate(() => window.__terminals().activeWindow);
          hotWalk.ringWrapped = await stripRing();
        } catch (e) {
          hotWalk.error = e.message;
          hotWalk.activeWindow = await page.evaluate(() => window.__terminals().activeWindow);
        }
        record(
          "wake: y visits the next hot loop and wraps past a dead one",
          hotWalk.first === `terminal:${siblingTerm.slice(0, 8)}` &&
            hotWalk.wrapped === `terminal:${targetTerm.slice(0, 8)}`,
          JSON.stringify(hotWalk),
        );
        record(
          "wake: the hot strip rings the loop the walk is on, and only it",
          hotWalk.ringFirst?.term === siblingTerm &&
            hotWalk.ringFirst?.count === 1 &&
            hotWalk.ringWrapped?.term === targetTerm &&
            hotWalk.ringWrapped?.count === 1,
          JSON.stringify({
            first: { term: hotWalk.ringFirst?.term, count: hotWalk.ringFirst?.count },
            wrapped: { term: hotWalk.ringWrapped?.term, count: hotWalk.ringWrapped?.count },
          }),
        );
        const ringPaint = hotWalk.ringWrapped;
        record(
          "wake: the ring is actually painted (differs from a plain hot row)",
          Boolean(ringPaint?.ring && ringPaint.plain) &&
            ringPaint.ring.shadow !== "none" &&
            ringPaint.ring.shadow !== ringPaint.plain.shadow &&
            ringPaint.ring.border !== ringPaint.plain.border &&
            ringPaint.ring.bg !== ringPaint.plain.bg,
          JSON.stringify({ ring: ringPaint?.ring, plain: ringPaint?.plain }),
        );

        // Shift+Y walks the same lane bottom up. Non-vacuous by construction: a
        // THIRD live loop makes the lane [decoy (dead), target, sibling, third]
        // and the walk sits on target, so a forward step would land on sibling
        // while the backward one must wrap past the top (and the dead decoy) to
        // third. Each step comes from a different router — the shell, the
        // Messages page (handed back before the jump) and the Requests page
        // (where bare y files a feature) — and together they retrace y's walk,
        // ending on target for the modal-ring check below.
        const thirdTerm = await page.evaluate(
          ({ target, sibling }) =>
            [...(window.__terminalViews?.keys() || [])].find(
              (id) => id !== target && id !== sibling,
            ) || null,
          { target: targetTerm, sibling: siblingTerm },
        );
        let thirdTaskId = null;
        const backWalk = { thirdTerm: thirdTerm?.slice(0, 8) || null };
        const shiftYFromSink = async () => {
          await page.evaluate(() => {
            const a = document.activeElement;
            if (a && a.blur && a !== document.querySelector("#keyboardSink")) a.blur();
            document.querySelector("#keyboardSink")?.focus();
          });
          await page.keyboard.down("Shift");
          await page.keyboard.press("y");
          await page.keyboard.up("Shift");
        };
        const landOn = (id) =>
          page.waitForFunction(
            (term) => window.__terminals().activeWindow === `terminal:${term.slice(0, 8)}`,
            { timeout: 8000 },
            id,
          );
        const requestsOpen = () =>
          page.evaluate(() => {
            const view = document.querySelector("#requestsView");
            return Boolean(view && !view.hidden && !view.classList.contains("hidden"));
          });
        try {
          if (!thirdTerm) throw new Error("no third terminal in the pool");
          thirdTaskId = await page.evaluate(async (terminalId) => {
            const response = await fetch("/api/tasks/_test/hot-signal", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                terminalId,
                type: "completion",
                title: "smoke hot third",
              }),
            });
            return (await response.json()).result?.id || null;
          }, thirdTerm);
          await page.waitForFunction(
            (id) => Boolean(document.querySelector(`#wakeStrip .wake-strip-row[data-term="${id}"]`)),
            { timeout: 8000 },
            thirdTerm,
          );
          await shiftYFromSink();
          await landOn(thirdTerm);
          backWalk.shell = await page.evaluate(() => window.__terminals().activeWindow);
          backWalk.shellRing = (await stripRing()).term?.slice(0, 8) || null;

          await bareCommand("m");
          await page.waitForFunction(
            "document.querySelector('#slackMessagesView')?.hidden === false",
            { timeout: 5000 },
          );
          await shiftYFromSink();
          await landOn(siblingTerm);
          backWalk.messages = await page.evaluate(() => ({
            activeWindow: window.__terminals().activeWindow,
            messagesOpen: document.querySelector("#slackMessagesView")?.hidden === false,
          }));

          await page.evaluate(async () => {
            const { openRequestsView } = await import("/plugins/requests/client/requests.js");
            openRequestsView();
          });
          await page.waitForFunction(
            "(() => { const v = document.querySelector('#requestsView'); return v && !v.hidden && !v.classList.contains('hidden'); })()",
            { timeout: 5000 },
          );
          await shiftYFromSink();
          await landOn(targetTerm);
          backWalk.requests = {
            activeWindow: await page.evaluate(() => window.__terminals().activeWindow),
            requestsOpen: await requestsOpen(),
          };

          // The file picker floats above every page and hears no
          // top-level-view:open, so both directions must close it before the
          // visit, or the visit lands underneath it with the keyboard stranded.
          // Press from INSIDE the picker (its own list), where the router hands
          // the key to the command table. Shift+Y wraps target -> third; y then
          // wraps third -> target, leaving the walk where the checks below expect.
          const pickerVisit = async (press, term) => {
            await bareCommand("c");
            await page.waitForFunction(
              () => {
                const picker = document.querySelector("#filePicker");
                return picker && !picker.hidden && picker.contains(document.activeElement);
              },
              { timeout: 5000 },
            );
            await press();
            await landOn(term);
            return page.evaluate(() => ({
              activeWindow: window.__terminals().activeWindow,
              pickerOpen: document.querySelector("#filePicker")?.hidden === false,
            }));
          };
          backWalk.pickerBack = await pickerVisit(async () => {
            await page.keyboard.down("Shift");
            await page.keyboard.press("y");
            await page.keyboard.up("Shift");
          }, thirdTerm);
          backWalk.pickerForward = await pickerVisit(() => page.keyboard.press("y"), targetTerm);
        } catch (e) {
          backWalk.error = e.message;
          backWalk.activeWindow = await page.evaluate(() => window.__terminals().activeWindow);
          backWalk.messagesOpen = await page.evaluate(
            () => document.querySelector("#slackMessagesView")?.hidden === false,
          );
          backWalk.requestsOpen = await requestsOpen();
          backWalk.pickerOpen = await page.evaluate(
            () => document.querySelector("#filePicker")?.hidden === false,
          );
          // Hand the screen back so a failure here can't cascade into the checks below.
          await page.evaluate(async () => {
            const { closeRequestsView } = await import("/plugins/requests/client/requests.js");
            closeRequestsView();
            const { closePicker } = await import("/js/picker.js");
            closePicker();
            if (document.querySelector("#slackMessagesView")?.hidden === false) {
              document.querySelector("#serviceBack")?.click();
            }
          });
        }
        record(
          "wake: Shift+Y visits the previous hot loop, wrapping at the top past a dead one",
          Boolean(thirdTerm) &&
            backWalk.shell === `terminal:${thirdTerm.slice(0, 8)}` &&
            backWalk.shellRing === thirdTerm.slice(0, 8),
          JSON.stringify(backWalk),
        );
        record(
          "wake: Shift+Y from Messages hands the page back and visits the previous loop",
          backWalk.messages?.activeWindow === `terminal:${siblingTerm.slice(0, 8)}` &&
            backWalk.messages.messagesOpen === false,
          JSON.stringify(backWalk.messages || backWalk),
        );
        record(
          "wake: Shift+Y from Requests visits the previous loop (bare y there files a feature)",
          backWalk.requests?.activeWindow === `terminal:${targetTerm.slice(0, 8)}` &&
            backWalk.requests.requestsOpen === false,
          JSON.stringify(backWalk.requests || backWalk),
        );
        record(
          "wake: Shift+Y and y from the file picker close it before visiting",
          backWalk.pickerBack?.activeWindow === `terminal:${thirdTerm?.slice(0, 8)}` &&
            backWalk.pickerBack.pickerOpen === false &&
            backWalk.pickerForward?.activeWindow === `terminal:${targetTerm.slice(0, 8)}` &&
            backWalk.pickerForward.pickerOpen === false,
          JSON.stringify({ back: backWalk.pickerBack, forward: backWalk.pickerForward, error: backWalk.error }),
        );

        // ...and the modal rings the SAME loop, so both surfaces agree on where
        // you are (the decoy loop is open in the same list and must stay plain).
        let modalRing = null;
        try {
          await bareCommand("q");
          await page.waitForFunction(
            "document.querySelector('#wakeView')?.hidden === false",
            { timeout: 5000 },
          );
          modalRing = await page.evaluate(() => {
            const rows = [...document.querySelectorAll("#wakeDaySurface .wake-row.current")];
            return {
              count: rows.length,
              text: rows[0]?.querySelector(".nm")?.textContent || "",
              hot: rows.every((row) => Boolean(row.querySelector(".wake-pill.hot"))),
            };
          });
          await page.keyboard.press("Escape");
          await page.waitForFunction(
            "document.querySelector('#wakeView')?.hidden === true",
            { timeout: 5000 },
          );
        } catch (e) {
          modalRing = { error: e.message };
        }
        record(
          "wake: the modal rings the same hot loop as the strip",
          modalRing?.count === 1 &&
            modalRing.hot === true &&
            modalRing.text.includes("smoke hot targeting"),
          JSON.stringify(modalRing),
        );

        // The WAKE modal and a focused strip task row route Shift+Y themselves
        // (bare y is park in both). With the three live loops and the walk on
        // target, each must step BACKWARD: modal target -> third (forward would
        // be sibling), then strip row third -> sibling (forward would be target).
        // Last, the cursorless start: completing sibling's loop while on it
        // leaves no cursor and no hot loop under the active terminal, so Shift+Y
        // must start from the bottom of [target, third] — third — where a bare
        // negated step would land on target.
        const routerWalk = {};
        let routerTaskId = null;
        let siblingLoopDone = false;
        try {
          if (!thirdTaskId) throw new Error("no third loop");
          await bareCommand("q");
          await page.waitForFunction(
            "document.querySelector('#wakeView')?.hidden === false",
            { timeout: 5000 },
          );
          await page.keyboard.down("Shift");
          await page.keyboard.press("y");
          await page.keyboard.up("Shift");
          await landOn(thirdTerm);
          routerWalk.modal = await page.evaluate(() => ({
            activeWindow: window.__terminals().activeWindow,
            wakeOpen: document.querySelector("#wakeView")?.hidden === false,
          }));

          routerTaskId = await page.evaluate(async () => {
            const response = await fetch("/api/tasks/capture", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: "smoke hot router task" }),
            });
            return (await response.json()).id || null;
          });
          await page.waitForFunction(
            (id) => Boolean(document.querySelector(`#wakeStrip .wake-strip-task-row[data-task-id="${id}"]`)),
            { timeout: 8000 },
            routerTaskId,
          );
          await page.click(`#wakeStrip .wake-strip-task-row[data-task-id="${routerTaskId}"]`);
          await page.waitForFunction(
            (id) => document.activeElement?.dataset?.taskId === id,
            { timeout: 5000 },
            routerTaskId,
          );
          await page.keyboard.down("Shift");
          await page.keyboard.press("y");
          await page.keyboard.up("Shift");
          await landOn(siblingTerm);
          routerWalk.stripRow = await page.evaluate(async (id) => {
            const snapshot = await fetch("/api/tasks").then((response) => response.json());
            return {
              activeWindow: window.__terminals().activeWindow,
              taskState: (snapshot.tasks || []).find((task) => task.id === id)?.state || null,
            };
          }, routerTaskId);

          await page.evaluate(async (id) => {
            await fetch("/api/tasks/done", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id }),
            });
          }, nextHotTaskId);
          siblingLoopDone = true;
          await page.waitForFunction(
            (id) => !document.querySelector(`#wakeStrip .wake-strip-row[data-term="${id}"]`),
            { timeout: 8000 },
            siblingTerm,
          );
          await shiftYFromSink();
          await landOn(thirdTerm);
          routerWalk.cursorless = await page.evaluate(() => window.__terminals().activeWindow);
        } catch (e) {
          routerWalk.error = e.message;
          routerWalk.activeWindow = await page.evaluate(() => window.__terminals().activeWindow);
          await page.evaluate(() => {
            if (document.querySelector("#wakeView")?.hidden === false) {
              document.querySelector("#wakeClose")?.click();
            }
          });
        }
        record(
          "wake: Shift+Y in the WAKE modal closes it and visits the previous loop",
          routerWalk.modal?.activeWindow === `terminal:${thirdTerm?.slice(0, 8)}` &&
            routerWalk.modal.wakeOpen === false,
          JSON.stringify(routerWalk),
        );
        record(
          "wake: Shift+Y on a focused strip task row visits the previous loop, not park",
          routerWalk.stripRow?.activeWindow === `terminal:${siblingTerm.slice(0, 8)}` &&
            routerWalk.stripRow.taskState === "tray",
          JSON.stringify(routerWalk.stripRow || routerWalk),
        );
        record(
          "wake: Shift+Y with no cursor starts from the bottom of the lane",
          routerWalk.cursorless === `terminal:${thirdTerm?.slice(0, 8)}`,
          JSON.stringify(routerWalk),
        );

        for (const id of [targetTaskId, siblingLoopDone ? null : nextHotTaskId, thirdTaskId, routerTaskId]) {
          if (!id) continue;
          await page.evaluate(async (taskId) => {
            await fetch("/api/tasks/done", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: taskId }),
            });
          }, id);
        }
      }

      // Leave the compact hot strip in its prior empty state for the final
      // console/error assertion.
      await page.evaluate(async (id) => {
        await fetch("/api/tasks/done", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id }),
        });
      }, contextTasks.decoyId);
      await page.waitForFunction(
        "(() => { const s = document.querySelector('#wakeStrip'); return !s || s.hidden || !s.querySelector('.wake-strip-hot-row, .wake-strip-task-row'); })()",
        { timeout: 8000 },
      );
    } catch (e) {
      record("wake: hot strip + modal + verb round-trip", false, e.message);
    }

    // W2 — the left strip's SLEEPING group and the WAKE notification (2026-10-08:
    // WAKE sleep is the user's notification system). Sleepers sit directly under
    // Hot, soonest wake first, with forward-only labels; a quiet dropped watch is
    // never listed; a click opens WAKE with the row selected in the ledger; every
    // key a focused sleeping row handles is consumed, so none reaches the ACTIVE
    // terminal's hot loop (keyboard.js routes a stray d/s/q to hot:<active>).
    // A `wake` card is synthesized onto the page's real notification socket (the
    // isolated server mints none by itself): its toast and an #open=wake: hash
    // must both route through wake.js.
    {
      const sleepCheck = "wake: Sleeping group + wake notification round-trip";
      let sleepFixture = null;
      const sleepPosts = [];
      const recordSleepPost = (request) => {
        if (request.method() !== "POST") return;
        const { pathname } = new URL(request.url());
        if (!pathname.startsWith("/api/tasks/") && pathname !== "/api/notifications/ack") return;
        let body = null;
        try {
          body = JSON.parse(request.postData() || "null");
        } catch { /* not JSON */ }
        sleepPosts.push({ path: pathname, id: body?.id || null, command: body?.command || null });
      };
      const sleepRowFocus = (taskId) =>
        page.evaluate((id) => {
          const row = [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
            .find((candidate) => candidate.dataset.taskId === id);
          row?.focus();
          return document.activeElement === row && Boolean(row);
        }, taskId);
      const closeWake = async () => {
        await page.evaluate(() => {
          if (document.querySelector("#wakeView")?.hidden === false) {
            document.querySelector("#wakeClose")?.click();
          }
        });
        await page.waitForFunction("document.querySelector('#wakeView')?.hidden === true", { timeout: 5000 });
      };
      const ledgerSelection = () =>
        page.evaluate(() => ({
          open: document.querySelector("#wakeView")?.hidden === false,
          ledgerFocused: Boolean(
            document.querySelector("#wakeView .wake-ledger")?.classList.contains("focused"),
          ),
          selected:
            document.querySelector("#wakeLedgerScroll .wake-lrow.selected .nm")?.textContent || "",
          durationOpen: Boolean(document.querySelector("#wakeDurInput")),
          stripFocused: Boolean(document.activeElement?.closest?.("#wakeStrip")),
        }));
      const taskState = (id) =>
        page.evaluate(async (taskId) => {
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return (snapshot.tasks || []).find((task) => task.id === taskId)?.state || null;
        }, id);
      try {
        await ensureToolFrameClosed();
        await closeWake().catch(() => {});
        // A real terminal in the shown workspace owns an OPEN hot loop for the
        // whole block: it is what an unconsumed strip key would act on.
        const terms = await page.evaluate(() => {
          const ids = [...(window.__terminalViews?.keys() || [])].filter(
            (id) => window.__terminalViews.get(id)?.wrapper.isConnected,
          );
          return { term: ids[0] || null, sibling: ids[1] || null };
        });
        if (!terms.term) throw new Error("no live terminal for the Sleeping key checks");
        sleepFixture = await page.evaluate(async (terminalId) => {
          const post = async (path, body) => {
            const response = await fetch(path, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            });
            const json = await response.json().catch(() => ({}));
            if (!response.ok || json.ok === false) {
              throw new Error(`${path} failed: ${response.status} ${JSON.stringify(json)}`);
            }
            return json;
          };
          const now = Date.now();
          const hot = await post("/api/tasks/_test/hot-signal", {
            terminalId,
            type: "completion",
            title: "smoke sleep hot loop",
          });
          const capture = async (title, extra = {}) =>
            (await post("/api/tasks/capture", { title, ...extra })).id;
          const soonId = await capture("smoke sleep soon", { wakeAt: now + 23 * 60e3 });
          const laterId = await capture("smoke sleep later", { wakeAt: now + 3 * 24 * 3600e3 });
          const waitingId = await capture("smoke sleep waiting");
          await post("/api/tasks/wait", {
            id: waitingId,
            who: "smoke",
            backstop: now + 2 * 3600e3 + 5 * 60e3,
          });
          const parkedId = await capture("smoke sleep parked");
          await post("/api/tasks/park", { id: parkedId, parole: now + 40 * 24 * 3600e3 });
          const awakeId = await capture("smoke sleep awake tray");
          // A watermark-dismissed Linear ticket stays LIVE as a quiet `dropped`
          // watch: dormant, but never a Sleeping row.
          const quietId = "linear:SMOKE-QUIET";
          await post("/api/tasks/ingest", {
            source: "linear",
            items: [{
              id: quietId,
              title: "smoke quiet dropped watch",
              sourceRef: { source: "linear", key: "SMOKE-QUIET" },
              type: "ticket",
            }],
          });
          await post("/api/tasks/drop", { id: quietId });
          const snapshot = await fetch("/api/tasks").then((response) => response.json());
          return {
            hotId: hot.result?.id || null,
            soonId,
            laterId,
            waitingId,
            parkedId,
            awakeId,
            quietId,
            quietState: (snapshot.tasks || []).find((task) => task.id === quietId)?.state || null,
            extraIds: [],
          };
        }, terms.term);
        if (!sleepFixture.hotId || sleepFixture.quietState !== "dropped") {
          throw new Error(`bad Sleeping fixture: ${JSON.stringify(sleepFixture)}`);
        }
        const fixtureSleepIds = [
          sleepFixture.soonId,
          sleepFixture.waitingId,
          sleepFixture.laterId,
          sleepFixture.parkedId,
        ];
        await page.waitForFunction(
          (ids) => {
            const shown = [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
              .map((row) => row.dataset.taskId);
            return ids.every((id) => shown.includes(id)) &&
              Boolean(document.querySelector("#wakeStrip .wake-strip-hot-row")) &&
              Boolean(document.querySelector("#wakeStrip .wake-strip-task-row"));
          },
          { timeout: 8000 },
          fixtureSleepIds,
        );

        // (1) Placement, order, labels, glyphs, and the row contract.
        const group = await page.evaluate((ids) => {
          const strip = document.querySelector("#wakeStrip");
          const kind = (element) => {
            if (element.classList.contains("wake-strip-head")) {
              return `head:${["hot", "sleeping", "tasks"].find((name) => element.classList.contains(name)) || "?"}`;
            }
            if (element.classList.contains("wake-strip-sleep-row")) return "sleep";
            if (element.classList.contains("wake-strip-hot-row")) return "hot";
            if (element.classList.contains("wake-strip-task-row")) return "task";
            return "other";
          };
          const order = [...strip.children].map(kind).filter((name, index, list) => name !== list[index - 1]);
          const rows = [...strip.querySelectorAll(".wake-strip-sleep-row")]
            .filter((row) => ids.includes(row.dataset.taskId))
            .map((row) => ({
              id: row.dataset.taskId,
              g: row.querySelector(".g")?.textContent || "",
              when: row.querySelector(".when")?.textContent || "",
              term: row.hasAttribute("data-term"),
              foreign: row.classList.contains("wake-strip-hot-row") ||
                row.classList.contains("wake-strip-task-row"),
            }));
          const sleepCount = strip.querySelector(".wake-strip-head.sleeping .c");
          const hotCount = strip.querySelector(".wake-strip-head.hot .c");
          return {
            order,
            rows,
            quietShown: strip.innerText.includes("smoke quiet dropped watch"),
            countColor: sleepCount ? getComputedStyle(sleepCount).color : null,
            hotCountColor: hotCount ? getComputedStyle(hotCount).color : null,
          };
        }, fixtureSleepIds);
        const labelOk = (row, re) => Boolean(row) && re.test(row.when);
        const [soonRow, waitingRow, laterRow, parkedRow] = group.rows;
        record(
          "wake: Sleeping sits under Hot, soonest first, forward labels, never a dropped watch",
          group.order.join(",") === "head:hot,hot,head:sleeping,sleep,head:tasks,task" &&
            group.rows.map((row) => row.id).join(",") === fixtureSleepIds.join(",") &&
            labelOk(soonRow, /^in 2[23]m$/) &&
            labelOk(waitingRow, /^in 2h · \d\d:\d\d$/) &&
            labelOk(laterRow, /^[A-Z][a-z]{2} \d\d:\d\d$/) &&
            labelOk(parkedRow, /^[A-Z][a-z]{2} \d{1,2}$/) &&
            soonRow?.g === "◌" && waitingRow?.g === "⏳" && parkedRow?.g === "⏸" &&
            group.rows.every((row) => !row.term && !row.foreign) &&
            !group.quietShown &&
            Boolean(group.countColor) &&
            group.countColor !== group.hotCountColor,
          JSON.stringify(group),
        );

        // (2) A date already reached reads "due", never an age. The store
        // surfaces a due sleeper on its next sweep, so deliver one through the
        // real task socket for this render-only check, then retract it.
        const dueId = "smoke-due-sleeper";
        const due = await page.evaluate(async (id) => {
          const socket = window.__smokeSockets?.["/api/tasks/socket"];
          if (!socket) return { error: "no tracked task socket" };
          const deliver = (frame) =>
            socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
          deliver({
            type: "delta",
            task: {
              id,
              title: "smoke due sleeper",
              source: "manual",
              lane: "cool",
              state: "asleep",
              trigger: { date: Date.now() - 5 * 60e3, watermark: null, who: null, anchored: false },
              createdAt: Date.now() - 3600e3,
              seq: 1,
            },
          });
          const rows = [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")];
          const row = rows.find((candidate) => candidate.dataset.taskId === id);
          const result = {
            first: rows[0]?.dataset.taskId || null,
            when: row?.querySelector(".when")?.textContent || null,
          };
          deliver({ type: "delta", removed: true, task: { id } });
          result.gone = ![...document.querySelectorAll("#wakeStrip [data-task-id]")]
            .some((candidate) => candidate.dataset.taskId === id);
          return result;
        }, dueId);
        record(
          "wake: a Sleeping row whose date has come reads 'due', never an age",
          due.first === dueId && due.when === "due" && due.gone === true,
          JSON.stringify(due),
        );

        // (3) A click opens WAKE with that row selected in the ledger; the head
        // opens the ledger on the soonest sleeper.
        await page.click(`#wakeStrip .wake-strip-sleep-row[data-task-id="${sleepFixture.laterId}"]`);
        await page.waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 });
        const rowClick = await ledgerSelection();
        await closeWake();
        await page.click("#wakeStrip .wake-strip-head.sleeping");
        await page.waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 });
        const headClick = await ledgerSelection();
        await closeWake();
        record(
          "wake: clicking a sleeping row (or the head) opens WAKE selected in the ledger",
          rowClick.ledgerFocused && rowClick.selected.includes("smoke sleep later") &&
            !rowClick.durationOpen && !rowClick.stripFocused &&
            headClick.ledgerFocused && headClick.selected.includes("smoke sleep soon"),
          JSON.stringify({ rowClick, headClick }),
        );

        // (4) Focus on a sleeping row survives an unrelated task delta.
        const focusedBefore = await sleepRowFocus(sleepFixture.laterId);
        await page.evaluate(() => { window.__wakeFocusedRow = document.activeElement; });
        const unrelatedId = await page.evaluate(async () => {
          const response = await fetch("/api/tasks/capture", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "smoke sleep unrelated delta" }),
          });
          return (await response.json()).id || null;
        });
        sleepFixture.extraIds.push(unrelatedId);
        await page.waitForFunction(
          (id) => [...document.querySelectorAll("#wakeStrip .wake-strip-task-row")]
            .some((row) => row.dataset.taskId === id),
          { timeout: 8000 },
          unrelatedId,
        );
        const focusAfter = await page.evaluate(() => {
          const sameNode = document.activeElement === window.__wakeFocusedRow;
          delete window.__wakeFocusedRow;
          return {
            id: document.activeElement?.dataset?.taskId || null,
            sleepRow: Boolean(document.activeElement?.classList?.contains("wake-strip-sleep-row")),
            sameNode,
          };
        });
        record(
          "wake: keyboard focus on a sleeping row survives an unrelated delta (the same row node: 4.31c's keyed strip)",
          focusedBefore && focusAfter.id === sleepFixture.laterId && focusAfter.sleepRow && focusAfter.sameNode,
          JSON.stringify({ focusedBefore, focusAfter }),
        );

        // (5) Keys on a focused sleeping row act on THAT row, and are consumed:
        // the active terminal's open hot loop never sees a POST.
        await page.evaluate((id) => {
          const view = window.__terminalViews.get(id);
          view.wrapper.click();
          view.terminal.focus();
        }, terms.term);
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          (id) => window.__terminals?.().vimMode === "normal" &&
            window.__terminalViews.get(id)?.wrapper.classList.contains("window-focused"),
          { timeout: 5000 },
          terms.term,
        );
        page.on("request", recordSleepPost);
        const keyResults = {};
        // d — done on the focused row
        // A wait that times out is recorded below with the POSTs that did fire.
        const taskGone = (id) =>
          page
            .waitForFunction(
              async (taskId) => !(await fetch("/api/tasks").then((r) => r.json())).tasks
                .some((t) => t.id === taskId),
              { timeout: 8000 },
              id,
            )
            .then(() => true, () => false);
        keyResults.dFocused = await sleepRowFocus(sleepFixture.soonId);
        await page.keyboard.press("d");
        keyResults.dGone = await taskGone(sleepFixture.soonId);
        // x — drop (a sourceless task leaves the store)
        keyResults.xFocused = await sleepRowFocus(sleepFixture.waitingId);
        await page.keyboard.press("x");
        keyResults.xGone = await taskGone(sleepFixture.waitingId);
        // Enter / q / s / y — open WAKE on this row (never the hot loop's sleep editor)
        for (const key of ["Enter", "q", "s", "y"]) {
          keyResults[`${key}Focused`] = await sleepRowFocus(sleepFixture.laterId);
          await page.keyboard.press(key);
          await page
            .waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 })
            .catch(() => {});
          keyResults[key] = await ledgerSelection();
          await closeWake().catch(() => {});
        }
        // Escape — back to the workspace
        keyResults.escFocused = await sleepRowFocus(sleepFixture.laterId);
        await page.keyboard.press("Escape");
        keyResults.escLeft = await page.evaluate(
          () => !document.activeElement?.closest?.("#wakeStrip"),
        );
        // p — wake it now (a cool task goes to Today)
        keyResults.pFocused = await sleepRowFocus(sleepFixture.parkedId);
        await page.keyboard.press("p");
        keyResults.pToday = await page
          .waitForFunction(
            async (id) => (await fetch("/api/tasks").then((r) => r.json())).tasks
              .find((t) => t.id === id)?.state === "today",
            { timeout: 8000 },
            sleepFixture.parkedId,
          )
          .then(() => true, () => false);
        await new Promise((resolve) => setTimeout(resolve, 150));
        page.off("request", recordSleepPost);
        const hotState = await taskState(sleepFixture.hotId);
        const taskPosts = sleepPosts.filter((post) => post.path.startsWith("/api/tasks/"));
        const opened = ["Enter", "q", "s", "y"].every((key) =>
          keyResults[key]?.ledgerFocused &&
          keyResults[key].selected.includes("smoke sleep later") &&
          !keyResults[key].durationOpen);
        record(
          "wake: d/x/Enter/q/s/y/Escape/p on a focused sleeping row act on it and never reach the active hot loop",
          Object.entries(keyResults).filter(([name]) => name.endsWith("Focused")).every(([, ok]) => ok) &&
            keyResults.dGone && keyResults.xGone && keyResults.pToday &&
            opened &&
            keyResults.escLeft &&
            hotState === "open" &&
            !taskPosts.some((post) => post.id === sleepFixture.hotId) &&
            JSON.stringify(taskPosts.map((post) => `${post.path}:${post.id}`)) ===
              JSON.stringify([
                `/api/tasks/done:${sleepFixture.soonId}`,
                `/api/tasks/drop:${sleepFixture.waitingId}`,
                `/api/tasks/wake:${sleepFixture.parkedId}`,
              ]),
          JSON.stringify({ keyResults, hotState, taskPosts }),
        );

        // (6) Shift+Y on a sleeping row is the hot lane's backward walk, as on
        // every strip row: it visits a loop's terminal (from the sibling, when
        // there is one) and never acts on the sleeper.
        await page.evaluate((id) => {
          const view = window.__terminalViews.get(id);
          view.wrapper.click();
        }, terms.sibling || terms.term);
        page.on("request", recordSleepPost);
        const walkPostsFrom = sleepPosts.length;
        const walkFocused = await sleepRowFocus(sleepFixture.laterId);
        await page.keyboard.down("Shift");
        await page.keyboard.press("y");
        await page.keyboard.up("Shift");
        const walkLanded = await page
          .waitForFunction(
            async () => {
              if (document.activeElement?.closest?.("#wakeStrip")) return false;
              const active = window.__terminals().activeWindow || "";
              const loops = ((await fetch("/api/tasks").then((r) => r.json())).tasks || [])
                .filter((task) => task.lane === "hot" && task.state === "open" && task.sourceRef?.key);
              return loops.some((task) => active === `terminal:${task.sourceRef.key.slice(0, 8)}`);
            },
            { timeout: 5000 },
          )
          .then(() => true, () => false);
        await new Promise((resolve) => setTimeout(resolve, 150));
        page.off("request", recordSleepPost);
        const walkSleeper = await taskState(sleepFixture.laterId);
        const walkPosts = sleepPosts.slice(walkPostsFrom).filter((post) => post.path.startsWith("/api/tasks/"));
        const walkModal = await page.evaluate(() => document.querySelector("#wakeView")?.hidden === false);
        record(
          "wake: Shift+Y from a sleeping row walks the hot lane back and never acts on the sleeper",
          walkFocused && walkLanded && walkSleeper === "asleep" && walkPosts.length === 0 && !walkModal,
          JSON.stringify({ walkFocused, walkLanded, walkSleeper, walkPosts, walkModal }),
        );
        if (walkModal) await closeWake().catch(() => {});
        await page.evaluate(() => document.activeElement?.blur?.());

        // (6b-e) Focus never leaves the strip on a repaint (the focus-routing
        // invariant), and no strip key reaches the ACTIVE terminal's open hot
        // loop (hotId, on terms.term in normal mode): <body> would hand the next
        // d/s/q to keyboard.js's hot:<active> context.
        const activeTermNormal = async () => {
          await page.evaluate((id) => {
            const view = window.__terminalViews.get(id);
            view.wrapper.click();
            view.terminal.focus();
          }, terms.term);
          await page.keyboard.press("Escape");
          await page.waitForFunction(
            (id) => window.__terminals?.().vimMode === "normal" &&
              window.__terminalViews.get(id)?.wrapper.classList.contains("window-focused"),
            { timeout: 5000 },
            terms.term,
          );
        };
        const stripFocus = () =>
          page.evaluate(() => {
            const el = document.activeElement;
            return {
              id: el?.dataset?.taskId || null,
              kind: ["wake-strip-hot-row", "wake-strip-sleep-row", "wake-strip-task-row", "wake-strip-head"]
                .find((name) => el?.classList?.contains(name)) || el?.tagName || null,
            };
          });
        const postSlice = (from) =>
          sleepPosts.slice(from).filter((post) => post.path.startsWith("/api/tasks/"))
            .map((post) => `${post.path}:${post.id}`);
        const fixturePost = (path, body) =>
          page.evaluate(async ({ path: url, body: payload }) => {
            const response = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            });
            const json = await response.json().catch(() => ({}));
            if (!response.ok || json.ok === false) {
              throw new Error(`${url} failed: ${response.status} ${JSON.stringify(json)}`);
            }
            return json;
          }, { path, body });
        const sleepRowShown = (id) =>
          page.waitForFunction(
            (taskId) => [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
              .some((row) => row.dataset.taskId === taskId),
            { timeout: 8000 },
            id,
          );
        page.on("request", recordSleepPost);

        // (6b) A focused sleeping row whose hot loop wakes (`w` here; its timer
        // repaints the same way) keeps focus as that loop's HOT row, and the
        // row's `d` ends THAT loop. A fake terminal id keeps the woken loop off
        // every real terminal.
        const wokeTerm = `smoke-woken-${Date.now()}`;
        const wokeHotId = (await fixturePost("/api/tasks/_test/hot-signal", {
          terminalId: wokeTerm,
          type: "completion",
          title: "smoke sleep woken hot loop",
        })).result?.id || null;
        sleepFixture.extraIds.push(wokeHotId);
        await fixturePost("/api/tasks/sleep", { id: wokeHotId, date: Date.now() + 30 * 60e3 });
        await sleepRowShown(wokeHotId);
        await activeTermNormal();
        const wokePostsFrom = sleepPosts.length;
        const wokeFocused = await sleepRowFocus(wokeHotId);
        await page.keyboard.press("w");
        await page
          .waitForFunction(
            (term) => [...document.querySelectorAll("#wakeStrip .wake-strip-hot-row")]
              .some((row) => row.dataset.term === term),
            { timeout: 8000 },
            wokeTerm,
          )
          .catch(() => {});
        const wokeFocus = await stripFocus();
        await page.keyboard.press("d");
        const wokeGone = await taskGone(wokeHotId);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const wokeActiveHot = await taskState(sleepFixture.hotId);
        const wokePosts = postSlice(wokePostsFrom);
        record(
          "wake: a focused sleeper that wakes keeps focus as its Hot row, whose d ends THAT loop (never the active terminal's)",
          wokeFocused && wokeFocus.kind === "wake-strip-hot-row" && wokeFocus.id === wokeHotId &&
            wokeGone && wokeActiveHot === "open" &&
            JSON.stringify(wokePosts) ===
              JSON.stringify([`/api/tasks/wake:${wokeHotId}`, `/api/tasks/done:${wokeHotId}`]),
          JSON.stringify({ wokeFocused, wokeFocus, wokeGone, wokeActiveHot, wokePosts }),
        );

        // (6c) `d` on a focused sleeping row hands focus to the NEXT sleeping
        // row (never <body>), and a held `d` (key repeat) never acts on it.
        const removalNow = Date.now();
        const firstGoneId = (await fixturePost("/api/tasks/capture", {
          title: "smoke sleep removal first",
          wakeAt: removalNow + 10 * 60e3,
        })).id;
        const nextKeptId = (await fixturePost("/api/tasks/capture", {
          title: "smoke sleep removal next",
          wakeAt: removalNow + 11 * 60e3,
        })).id;
        sleepFixture.extraIds.push(firstGoneId, nextKeptId);
        await sleepRowShown(nextKeptId);
        await activeTermNormal();
        const removalPostsFrom = sleepPosts.length;
        const removalFocused = await sleepRowFocus(firstGoneId);
        await page.keyboard.down("d");
        const firstGone = await taskGone(firstGoneId);
        const handedTo = await page
          .waitForFunction(
            (id) => document.activeElement?.dataset?.taskId === id,
            { timeout: 5000 },
            nextKeptId,
          )
          .then(() => true, () => false);
        const handedFocus = await stripFocus();
        await page.keyboard.down("d"); // auto-repeat: event.repeat === true
        await page.keyboard.up("d");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const nextState = await taskState(nextKeptId);
        const removalActiveHot = await taskState(sleepFixture.hotId);
        const removalPosts = postSlice(removalPostsFrom);
        record(
          "wake: d on a focused sleeping row moves focus to the next sleeper, and a held d never acts on it",
          removalFocused && firstGone && handedTo && handedFocus.kind === "wake-strip-sleep-row" &&
            nextState === "asleep" && removalActiveHot === "open" &&
            JSON.stringify(removalPosts) === JSON.stringify([`/api/tasks/done:${firstGoneId}`]),
          JSON.stringify({ removalFocused, firstGone, handedTo, handedFocus, nextState, removalActiveHot, removalPosts }),
        );

        // (6d) A focused sleeper pushed past the eighth Sleeping slot by a
        // sooner one stays listed and focused (the slice follows it, dropping
        // the top instead).
        const fillNow = Date.now();
        const shownBefore = await page.evaluate(
          () => document.querySelectorAll("#wakeStrip .wake-strip-sleep-row").length,
        );
        for (let i = shownBefore; i < 8; i += 1) {
          sleepFixture.extraIds.push((await fixturePost("/api/tasks/capture", {
            title: `smoke sleep fill ${i}`,
            wakeAt: fillNow + (20 + i) * 60e3,
          })).id);
        }
        await page.waitForFunction(
          "document.querySelectorAll('#wakeStrip .wake-strip-sleep-row').length === 8",
          { timeout: 8000 },
        );
        const { eighthId, sleepingTotal } = await page.evaluate(() => ({
          eighthId: [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")][7]?.dataset.taskId || null,
          sleepingTotal: Number(document.querySelector("#wakeStrip .wake-strip-head.sleeping .c")?.textContent),
        }));
        const eighthFocused = await sleepRowFocus(eighthId);
        const soonerId = (await fixturePost("/api/tasks/capture", {
          title: "smoke sleep sooner",
          wakeAt: fillNow + 5 * 60e3,
        })).id;
        sleepFixture.extraIds.push(soonerId);
        await page
          .waitForFunction(
            (total) => Number(document.querySelector("#wakeStrip .wake-strip-head.sleeping .c")?.textContent) === total + 1,
            { timeout: 8000 },
            sleepingTotal,
          )
          .catch(() => {});
        const pushed = await page.evaluate(() => ({
          shown: [...document.querySelectorAll("#wakeStrip .wake-strip-sleep-row")]
            .map((row) => row.dataset.taskId),
          focused: document.activeElement?.dataset?.taskId || null,
          count: Number(document.querySelector("#wakeStrip .wake-strip-head.sleeping .c")?.textContent),
        }));
        record(
          "wake: a focused sleeper pushed past the eighth slot stays shown and keeps focus",
          eighthFocused && pushed.count === sleepingTotal + 1 && pushed.shown.length === 8 &&
            pushed.shown.includes(eighthId) && pushed.focused === eighthId,
          JSON.stringify({ eighthId, sleepingTotal, eighthFocused, soonerId, pushed }),
        );

        // (6e) Shifted row verbs (normalizedKey lowercases them) on a focused
        // sleeping, awake-task or hot row are eaten: none reaches the active
        // terminal's hot loop as a bare d/s/q, and none acts on the row.
        await activeTermNormal();
        const shiftedPostsFrom = sleepPosts.length;
        const shifted = [];
        const focusStripRow = (kind, value) =>
          page.evaluate(({ rowKind, match }) => {
            const rows = [...document.querySelectorAll(`#wakeStrip .wake-strip-${rowKind}-row`)];
            const row = rowKind === "hot"
              ? rows.find((candidate) => candidate.dataset.term === match)
              : rows.find((candidate) => !match || candidate.dataset.taskId === match);
            row?.focus();
            return Boolean(row) && document.activeElement === row;
          }, { rowKind: kind, match: value });
        for (const [kind, value] of [["sleep", eighthId], ["task", null], ["hot", terms.term]]) {
          for (const letter of ["s", "q", "x", "d"]) {
            const focused = await focusStripRow(kind, value);
            await page.keyboard.down("Shift");
            await page.keyboard.press(letter);
            await page.keyboard.up("Shift");
            await new Promise((resolve) => setTimeout(resolve, 120));
            const after = await page.evaluate(() => ({
              wakeOpen: document.querySelector("#wakeView")?.hidden === false,
              inStrip: Boolean(document.activeElement?.closest?.("#wakeStrip")),
            }));
            shifted.push({ kind, letter, focused, ...after });
            if (after.wakeOpen) await closeWake().catch(() => {});
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        const shiftedActiveHot = await taskState(sleepFixture.hotId);
        const shiftedPosts = postSlice(shiftedPostsFrom);
        page.off("request", recordSleepPost);
        await page.evaluate(() => document.activeElement?.blur?.());
        record(
          "wake: Shift+D/S/Q/X on a focused sleeping, task or hot row are eaten (never the active terminal's hot loop)",
          shifted.length === 12 &&
            shifted.every((step) => step.focused && !step.wakeOpen && step.inStrip) &&
            shiftedActiveHot === "open" && shiftedPosts.length === 0,
          JSON.stringify({ shifted, shiftedActiveHot, shiftedPosts }),
        );

        // (6f) An armed `,` leader owns the next key on a focused strip row too:
        // `,s` / `,d` are workspace jumps (nothing past the last workspace),
        // never the hot or sleeping row's sleep/done.
        const homeWorkspace = await page.evaluate(async () =>
          (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey);
        const backHome = () =>
          page.evaluate(async (key) => {
            const { workspaceSlice } = await import("/js/core/state.js");
            if (key && workspaceSlice.get().activeWorkspaceKey !== key) {
              const { openWorkspace } = await import("/js/workspace.js");
              await openWorkspace(key);
            }
          }, homeWorkspace);
        // The first Sleeping row: a repaint (the workspace jump) re-slices the
        // group, so a deeper row may no longer be shown.
        const leaderSleepId = await page.evaluate(
          () => document.querySelector("#wakeStrip .wake-strip-sleep-row")?.dataset.taskId || null,
        );
        page.on("request", recordSleepPost);
        const leaderPostsFrom = sleepPosts.length;
        const leaderSteps = [];
        for (const [kind, value] of [["hot", terms.term], ["sleep", leaderSleepId]]) {
          for (const letter of ["s", "d"]) {
            await backHome();
            const focused = await focusStripRow(kind, value);
            await page.keyboard.press(",");
            const armed = await page
              .waitForFunction("document.querySelector('#status')?.textContent === ','", { timeout: 3000 })
              .then(() => true, () => false);
            await page.keyboard.press(letter);
            await new Promise((resolve) => setTimeout(resolve, 150));
            const after = await page.evaluate(async () => ({
              wakeOpen: document.querySelector("#wakeView")?.hidden === false,
              leader: (await import("/js/core/state.js")).overlaysSlice.get().leader,
            }));
            leaderSteps.push({ kind, letter, focused, armed, ...after });
            if (after.wakeOpen) await closeWake().catch(() => {});
          }
        }
        await backHome();
        await new Promise((resolve) => setTimeout(resolve, 200));
        page.off("request", recordSleepPost);
        const leaderActiveHot = await taskState(sleepFixture.hotId);
        const leaderSleeper = await taskState(leaderSleepId);
        const leaderPosts = postSlice(leaderPostsFrom);
        record(
          "wake: ,s / ,d on a focused hot or sleeping row go to the leader, never the row's sleep/done",
          leaderSteps.length === 4 &&
            leaderSteps.every((step) => step.focused && step.armed && !step.wakeOpen && !step.leader) &&
            leaderActiveHot === "open" && leaderSleeper === "asleep" && leaderPosts.length === 0,
          JSON.stringify({ leaderSteps, leaderActiveHot, leaderSleeper, leaderPosts }),
        );

        // (6g) A head that inherited the strip's focus from a vanished row is
        // still the strip context and eats the row verbs; a head the MOUSE
        // focused (a click opens WAKE and leaves Chrome's focus on it) is a plain
        // button, so after WAKE closes `s` reaches the normal-mode router and
        // opens the ACTIVE terminal's sleep editor, as it did before the strip
        // owned keys. The vanish is simulated: every awake task row leaves the
        // page's projection by a socket delta (the hot loop on the active
        // terminal stays, so an uneaten `s` would open its sleep editor) and
        // comes back the same way.
        await activeTermNormal();
        const awakeTasks = await page.evaluate(async () =>
          ((await fetch("/api/tasks").then((r) => r.json())).tasks || [])
            .filter((task) => task.state === "tray" || task.state === "today"));
        const deliverTaskFrame = (frame) =>
          page.evaluate((data) => {
            const socket = window.__smokeSockets?.["/api/tasks/socket"];
            if (!socket) return false;
            socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
            return true;
          }, frame);
        page.on("request", recordSleepPost);
        const headPostsFrom = sleepPosts.length;
        const handoffFocused = await focusStripRow("task", null);
        for (const task of awakeTasks) await deliverTaskFrame({ type: "delta", removed: true, task: { id: task.id } });
        const handoff = await stripFocus();
        await page.keyboard.press("s");
        await new Promise((resolve) => setTimeout(resolve, 150));
        const handoffWakeOpen = await page.evaluate(() => document.querySelector("#wakeView")?.hidden === false);
        if (handoffWakeOpen) await closeWake().catch(() => {});
        for (const task of awakeTasks) await deliverTaskFrame({ type: "delta", task });
        await page.waitForFunction(
          (count) => document.querySelectorAll("#wakeStrip .wake-strip-task-row").length === Math.min(count, 6),
          { timeout: 5000 },
          awakeTasks.length,
        );
        await activeTermNormal();
        await page.click("#wakeStrip .wake-strip-head.hot");
        await page.waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 });
        await closeWake();
        const clickedHead = await stripFocus();
        await page.keyboard.press("s");
        const clickedSleepEditor = await page
          .waitForFunction(
            "document.querySelector('#wakeView')?.hidden === false && Boolean(document.querySelector('#wakeDurInput'))",
            { timeout: 5000 },
          )
          .then(() => true, () => false);
        await closeWake().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 150));
        page.off("request", recordSleepPost);
        const headPosts = postSlice(headPostsFrom);
        record(
          "wake: a head handed the strip focus eats s; a mouse-clicked head lets s reach the active terminal's loop",
          handoffFocused && awakeTasks.length > 0 && handoff.kind === "wake-strip-head" &&
            !handoffWakeOpen &&
            clickedHead.kind === "wake-strip-head" && clickedSleepEditor &&
            headPosts.length === 0,
          JSON.stringify({ handoffFocused, awakeCount: awakeTasks.length, handoff, handoffWakeOpen, clickedHead, clickedSleepEditor, headPosts }),
        );
        await page.evaluate(() => document.activeElement?.blur?.());

        // (7) A wake card toasts, and its click opens WAKE on the woken task
        // (a manual task has no source) and acknowledges the card.
        const deliverWakeCard = (card) =>
          page.evaluate((entity) => {
            const socket = window.__smokeSockets?.["/api/notifications/socket"];
            if (!socket) return false;
            socket.dispatchEvent(new MessageEvent("message", {
              data: JSON.stringify({ type: "delta", notification: entity, alert: { toast: true, os: true } }),
            }));
            return true;
          }, card);
        const wakeCard = (taskId, title, raw) => ({
          id: `wake:${taskId}`,
          source: "wake",
          type: "task-woke",
          priority: "action",
          title,
          body: "Came due",
          state: "unread",
          deepLink: `#open=${encodeURIComponent(`wake:${taskId}`)}`,
          ts: Date.now(),
          raw: { taskId, source: "manual", lane: "cool", reason: "date", wokeFrom: "asleep", terminalId: null, slackRef: null, url: null, ...raw },
        });
        const toastFor = (taskId) => `.toast.toast-wake[data-notification-id="wake:${taskId}"]`;
        page.on("request", recordSleepPost);
        const delivered = await deliverWakeCard(
          wakeCard(sleepFixture.awakeId, "smoke sleep awake tray", {}),
        );
        const toast = await page
          .waitForSelector(toastFor(sleepFixture.awakeId), { timeout: 5000 })
          .catch(() => null);
        if (toast) await toast.click().catch(() => {});
        await page
          .waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 })
          .catch(() => {});
        const toastRoute = await page.evaluate(() => ({
          open: document.querySelector("#wakeView")?.hidden === false,
          selected: document.querySelector("#wakeDaySurface .wake-row.selected .nm")?.textContent || "",
        }));
        // Let the read acknowledgement POST leave the page.
        await new Promise((resolve) => setTimeout(resolve, 200));
        const acked = sleepPosts.some(
          (post) => post.path === "/api/notifications/ack" &&
            post.id === `wake:${sleepFixture.awakeId}` && post.command === "read",
        );
        await closeWake().catch(() => {});
        record(
          "notif: a wake card toasts and its click opens WAKE on the woken task (card read)",
          delivered && Boolean(toast) && toastRoute.open &&
            toastRoute.selected.includes("smoke sleep awake tray") && acked,
          JSON.stringify({ delivered, toast: Boolean(toast), toastRoute, acked }),
        );

        // (8) The OS-push deep link (#open=wake:<id>, steered into this tab)
        // routes too, and the hash is consumed.
        await page.evaluate((id) => {
          location.hash = `#open=${encodeURIComponent(`wake:${id}`)}`;
        }, sleepFixture.laterId);
        await page
          .waitForFunction("document.querySelector('#wakeView')?.hidden === false", { timeout: 5000 })
          .catch(() => {});
        const hashRoute = await ledgerSelection();
        const hashLeft = await page.evaluate(() => location.hash);
        await closeWake().catch(() => {});
        record(
          "notif: an #open=wake: deep link opens WAKE with that task selected",
          hashRoute.ledgerFocused && hashRoute.selected.includes("smoke sleep later") && hashLeft === "",
          JSON.stringify({ hashRoute, hashLeft }),
        );

        // (9) A hot-lane wake card visits its terminal (from a sibling).
        if (terms.sibling) {
          await page.evaluate((id) => {
            const view = window.__terminalViews.get(id);
            view.wrapper.click();
            view.terminal.focus();
          }, terms.sibling);
          await page.waitForFunction(
            (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
            { timeout: 5000 },
            terms.sibling,
          );
          await deliverWakeCard(wakeCard(sleepFixture.hotId, "smoke sleep hot loop", {
            source: "agent",
            lane: "hot",
            terminalId: terms.term,
          }));
          const hotToast = await page
            .waitForSelector(toastFor(sleepFixture.hotId), { timeout: 5000 })
            .catch(() => null);
          if (hotToast) await hotToast.click().catch(() => {});
          await page
            .waitForFunction(
              (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
              { timeout: 8000 },
              terms.term,
            )
            .catch(() => {});
          const hotLanding = await page.evaluate(() => window.__terminals().activeWindow);
          record(
            "notif: a hot-lane wake card's click visits its terminal",
            Boolean(hotToast) && hotLanding === `terminal:${terms.term.slice(0, 8)}`,
            JSON.stringify({ toast: Boolean(hotToast), hotLanding, sibling: terms.sibling }),
          );
        }

        // (10) Cold load: the task snapshot can land before channel.js's
        // workspaces projection (modelled by emptying workspaceSlice.workspaces). A hot
        // wake deep link must stay PENDING (no WAKE modal, hash kept, across a
        // terminal-inventory retry) and visit its terminal once the projection
        // is back (its workspaces:changed retry; the pushed inventory is silent
        // while nothing changes) — never settle for the modal and consume the
        // click.
        {
          if (terms.sibling) {
            await page.evaluate((id) => {
              const view = window.__terminalViews.get(id);
              view.wrapper.click();
              view.terminal.focus();
            }, terms.sibling);
            await page.waitForFunction(
              (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}`,
              { timeout: 5000 },
              terms.sibling,
            );
          }
          let pendingRoute = null;
          let held = 0;
          try {
            held = await page.evaluate(async () => {
              const { workspaceSlice } = await import("/js/core/state.js");
              window.__smokeHeldWorkspaces = workspaceSlice.get().workspaces;
              workspaceSlice.set({ workspaces: [] });
              return window.__smokeHeldWorkspaces.length;
            });
            await page.evaluate((id) => {
              location.hash = `#open=${encodeURIComponent(`wake:${id}`)}`;
            }, sleepFixture.hotId);
            await new Promise((resolve) => setTimeout(resolve, 1800)); // > one 1.5s inventory poll
            // A pushed inventory is silent while nothing changes: re-run it
            // (the probe-mode seam) so an inventory update lands in the hold.
            await page.evaluate(() => window.__reapplyTerminalInventory?.());
            pendingRoute = await page.evaluate(() => ({
              wakeOpen: document.querySelector("#wakeView")?.hidden === false,
              hash: location.hash,
            }));
          } finally {
            await page.evaluate(async () => {
              const { workspaceSlice } = await import("/js/core/state.js");
              if (window.__smokeHeldWorkspaces) workspaceSlice.set({ workspaces: window.__smokeHeldWorkspaces });
              delete window.__smokeHeldWorkspaces;
              // The projection landing (channel.js): the pending route's retry.
              window.dispatchEvent(new CustomEvent("workspaces:changed"));
            });
          }
          await page
            .waitForFunction(
              (id) => window.__terminals().activeWindow === `terminal:${id.slice(0, 8)}` && !location.hash,
              { timeout: 8000 },
              terms.term,
            )
            .catch(() => {});
          const coldLanding = await page.evaluate(() => ({
            active: window.__terminals().activeWindow,
            wakeOpen: document.querySelector("#wakeView")?.hidden === false,
            hash: location.hash,
          }));
          await closeWake().catch(() => {});
          record(
            "notif: a cold-load hot wake click waits for the workspaces projection, then visits its terminal",
            held > 0 && pendingRoute && !pendingRoute.wakeOpen &&
              pendingRoute.hash.startsWith("#open=wake") &&
              coldLanding.active === `terminal:${terms.term.slice(0, 8)}` &&
              !coldLanding.wakeOpen && coldLanding.hash === "",
            JSON.stringify({ held, pendingRoute, coldLanding, sibling: terms.sibling }),
          );
        }
        page.off("request", recordSleepPost);
      } catch (e) {
        page.off("request", recordSleepPost);
        record(sleepCheck, false, e.message);
      } finally {
        // Leave the strip empty and no WAKE toast, modal or #open hash behind.
        await page
          .evaluate(async (fixture) => {
            const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            if ((location.hash || "").startsWith("#open=")) {
              history.replaceState(null, "", location.pathname + location.search);
            }
            if (document.querySelector("#wakeView")?.hidden === false) {
              document.querySelector("#wakeClose")?.click();
            }
            const ids = fixture
              ? [
                fixture.hotId, fixture.soonId, fixture.laterId, fixture.waitingId,
                fixture.parkedId, fixture.awakeId, fixture.quietId, ...fixture.extraIds,
              ].filter(Boolean)
              : [];
            for (const id of ids) {
              await fetch("/api/tasks/done", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ id }),
              });
            }
            document
              .querySelectorAll(".toast-wake")
              .forEach((toast) => toast.remove());
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline) {
              const strip = document.querySelector("#wakeStrip");
              if (!strip || strip.hidden || !strip.querySelector(".wake-strip-row")) break;
              await sleep(50);
            }
          }, sleepFixture)
          .catch(() => {});
      }
    }

    // Plan → WAKE on a ticket already finished in WAKE (its id is a history
    // tombstone). The verb's ingest must ask to revive it (`revive: true` on the
    // wire), and this server honors it: the task comes back and is picked into
    // Today. Then a pick WAKE answers with {noop:true} (an older server that
    // ignores `revive`, stubbed at fetch) must be SAID on the card
    // (planState.verbError), never a silent "Picked".
    {
      const planCheck = "Plan: a verb on a ticket finished in WAKE sends revive and picks it back into Today";
      const planErrorCheck = "Plan: a verb WAKE answers with a noop says so on the card, never silently";
      const planTaskId = "linear:ENG-127";
      let planStage = "setup";
      const planIngests = [];
      const recordPlanIngest = (request) => {
        if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/tasks/ingest") return;
        try {
          const body = JSON.parse(request.postData() || "null");
          for (const item of body?.items || []) planIngests.push({ id: item?.id || null, revive: item?.revive === true });
        } catch { /* not JSON */ }
      };
      try {
        await ensureToolFrameClosed();
        await page.evaluate(async (id) => {
          const post = (path, body) => fetch(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          await post("/api/tasks/ingest", {
            source: "linear",
            items: [{
              id,
              title: "ENG-127 · Owned bottleneck elsewhere",
              sourceRef: { source: "linear", key: "ENG-127" },
              type: "ticket",
            }],
          });
          await post("/api/tasks/done", { id });
        }, planTaskId);
        planStage = "open Plan";
        await bareCommand("z");
        await page.waitForFunction(
          "!document.querySelector('#linearPlanView')?.hidden && document.querySelector('[data-plan-id=\"ENG-127\"]')",
          { timeout: 8000 },
        );
        await page.evaluate(() => document.querySelector("#linearPlanView")?.focus({ preventScroll: true }));
        planStage = "Plan search";
        await page.keyboard.press("/");
        await page.waitForFunction(
          "document.activeElement === document.querySelector('#linearPlanSearchInput')",
          { timeout: 5000 },
        );
        await page.type("#linearPlanSearchInput", "127");
        await page.waitForFunction(
          "[...document.querySelectorAll('#linearPlanSearchResults .search-result-title')].some((el) => /ENG-127/.test(el.textContent))",
          { timeout: 5000 },
        );
        planStage = "select ENG-127 in Next";
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          "document.querySelector('#linearPlanSearchOverlay').hidden" +
            " && document.querySelector('.plan-next-card.is-selected')?.dataset.planId === 'ENG-127'",
          { timeout: 5000 },
        );
        // Verbs (and their error line) live on the focused MAP card: Tab to
        // Projects, Enter into the map, which keeps the selected ticket.
        planStage = "focus ENG-127 on the map with an enabled pick";
        await page.keyboard.press("Tab");
        await page.waitForFunction(
          "document.querySelector('#linearPlanView')?.dataset.focusGroup === 'projects'",
          { timeout: 5000 },
        );
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          "document.querySelector('.plan-map-card.is-focus')?.dataset.planId === 'ENG-127'" +
            " && document.querySelector('.plan-map-card.is-focus [data-plan-verb=\"pick\"]:not([disabled])')",
          { timeout: 5000 },
        );
        page.on("request", recordPlanIngest);
        await page.click(".plan-map-card.is-focus [data-plan-verb=\"pick\"]");
        const outcome = await page
          .waitForFunction(
            async (id) => {
              const snapshot = await fetch("/api/tasks").then((response) => response.json());
              const state = (snapshot.tasks || []).find((task) => task.id === id)?.state || null;
              const note = [...document.querySelectorAll("#linearPlanView .plan-note")]
                .map((el) => el.textContent)
                .find((text) => /has no WAKE task/.test(text)) || "";
              return state === "today" || note ? { state, note } : null;
            },
            { timeout: 8000 },
            planTaskId,
          )
          .then((handle) => handle.jsonValue(), () => null);
        page.off("request", recordPlanIngest);
        const revived = planIngests.some((item) => item.id === planTaskId && item.revive);
        record(
          planCheck,
          Boolean(outcome) && outcome.state === "today" && !outcome.note && revived,
          JSON.stringify({ outcome, planIngests }),
        );

        planStage = "noop pick says so";
        await page.waitForFunction(
          "document.querySelector('.plan-map-card.is-focus')?.dataset.planId === 'ENG-127'" +
            " && document.querySelector('.plan-map-card.is-focus [data-plan-verb=\"pick\"]:not([disabled])')",
          { timeout: 8000 },
        );
        const noteBefore = await page.evaluate(() =>
          [...document.querySelectorAll("#linearPlanView .plan-note")]
            .some((el) => /has no WAKE task/.test(el.textContent)));
        await page.evaluate(() => {
          const realFetch = window.fetch;
          window.__smokePlanRealFetch = realFetch;
          window.fetch = (input, init) => {
            const raw = typeof input === "string" ? input : input?.url || "";
            if (new URL(raw, location.href).pathname === "/api/tasks/pick") {
              return Promise.resolve(new Response(JSON.stringify({ ok: true, noop: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }));
            }
            return realFetch(input, init);
          };
        });
        await page.click(".plan-map-card.is-focus [data-plan-verb=\"pick\"]");
        const noopNote = await page
          .waitForFunction(
            () => [...document.querySelectorAll("#linearPlanView .plan-note")]
              .map((el) => el.textContent)
              .find((text) => /has no WAKE task/.test(text)) || null,
            { timeout: 8000 },
          )
          .then((handle) => handle.jsonValue(), () => null);
        const noopStatus = await page.evaluate(() => document.querySelector("#status")?.textContent || "");
        record(
          planErrorCheck,
          !noteBefore &&
            /^ENG-127 has no WAKE task, so pick did nothing\.$/.test(noopNote || "") &&
            !/Picked ENG-127/.test(noopStatus),
          JSON.stringify({ noteBefore, noopNote, noopStatus }),
        );
      } catch (e) {
        const where = await page.evaluate(() => ({
          focus: document.querySelector(".plan-map-card.is-focus")?.dataset.planId || null,
          pick: document.querySelector(".plan-map-card.is-focus [data-plan-verb=\"pick\"]")?.outerHTML?.slice(0, 120) || null,
          active: document.activeElement?.id || document.activeElement?.tagName || null,
          group: document.querySelector("#linearPlanView")?.dataset.focusGroup || null,
        })).catch(() => null);
        record(planStage === "noop pick says so" ? planErrorCheck : planCheck, false, `${planStage}: ${e.message} ${JSON.stringify(where)}`);
      } finally {
        page.off("request", recordPlanIngest);
        await page
          .evaluate(async (id) => {
            if (window.__smokePlanRealFetch) {
              window.fetch = window.__smokePlanRealFetch;
              delete window.__smokePlanRealFetch;
            }
            await fetch("/api/tasks/done", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id }),
            });
            const search = document.querySelector("#linearPlanSearchOverlay");
            if (search) search.hidden = true;
            if (document.querySelector("#linearPlanView") && !document.querySelector("#linearPlanView").hidden) {
              document.querySelector("#serviceBack")?.click();
            }
          }, planTaskId)
          .catch(() => {});
        await page
          .waitForFunction("document.querySelector('#linearPlanView')?.hidden !== false", { timeout: 5000 })
          .catch(() => {});
      }
    }

    // X — an agent notification click lands on the terminal it NAMES, never just
    // its workspace (2026-10-07: "clicking on the notification for done does not
    // take me to the hot event, just the workspace"). Opening the workspace alone
    // restores its REMEMBERED window, so every check below is non-vacuous by
    // construction: the target sits in the STACK, a SIBLING is the active (and
    // so remembered) window of its workspace, and the layout must not move
    // (focus, not placement — the same contract as the WAKE hot-row click).
    // Covers the OS-push deep link (/api/notifications/open steers the existing
    // tab to #open=agent:<id> -> hashchange) from the same AND from a different
    // workspace, plus a real click on both in-app agent toasts: the unified
    // "waiting" toast and the terminal inventory's own "Work completed" toast;
    // then that the visit never acknowledges a sibling's own alert on the way,
    // and that it closes a page (Plan) covering the window pool.
    {
      const notifTargetCheck = "agent notification clicks land on the named stacked terminal";
      let notifHomeWs = null;
      let notifElsewhereWs = null;
      let notifTargetTerm = null;
      let notifSiblingTerm = null;
      try {
        await ensureToolFrameClosed();
        const fixture = await page.evaluate(async () => {
          const { workspaceSlice } = await import("/js/core/state.js");
          const poolIds = [...(window.__terminalViews?.keys() || [])];
          const targetTerm = poolIds.findLast(
            (id) => window.__terminalViews.get(id)?.wrapper.parentElement?.id === "terminalWindows",
          );
          return {
            homeWs: workspaceSlice.get().activeWorkspaceKey || null,
            targetTerm: targetTerm || null,
            siblingTerm: poolIds.find((id) => id !== targetTerm) || null,
          };
        });
        // The WAKE section leaves >=2 terminals in the active workspace with one
        // stacked. Without that fixture this check would prove nothing: fail loud.
        if (!fixture.homeWs || !fixture.targetTerm || !fixture.siblingTerm) {
          throw new Error(`fixture missing: ${JSON.stringify(fixture)}`);
        }
        const { homeWs, targetTerm, siblingTerm } = fixture;
        notifHomeWs = homeWs;
        notifTargetTerm = targetTerm;
        notifSiblingTerm = siblingTerm;
        const shortRef = (id) => `terminal:${id.slice(0, 8)}`;
        const openHash = `#open=${encodeURIComponent(`agent:${targetTerm}`)}`;
        const toastSelector = `.toast[data-notification-id="agent:${targetTerm}"]`;

        const landing = () =>
          page.evaluate(async (id) => {
            const { workspaceSlice } = await import("/js/core/state.js");
            const view = window.__terminalViews.get(id);
            const windowKey = (element) => {
              if (!element) return null;
              if (element.dataset.terminalId) return `terminal:${element.dataset.terminalId}`;
              if (element.dataset.fileId) return `file:${element.dataset.fileId}`;
              return null;
            };
            const windowsIn = (selector) =>
              [...document.querySelector(selector).children]
                .filter((element) => element.matches(".terminal-window, .file-window"))
                .map(windowKey);
            return {
              workspace: workspaceSlice.get().activeWorkspaceKey || null,
              activeWindow: window.__terminals().activeWindow,
              focused: view?.wrapper.classList.contains("window-focused") || false,
              master: windowsIn("#masterRegion"),
              stack: windowsIn("#terminalWindows"),
              targetParent: view?.wrapper.parentElement?.id || null,
              hash: location.hash,
            };
          }, targetTerm);
        // Make the sibling the active window of the home workspace. That is also
        // the window openWorkspace restores there, so a workspace-only visit
        // lands on it instead of the target.
        const focusSiblingAtHome = async () => {
          const current = await page.evaluate(
            async () => (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey,
          );
          if (current !== homeWs) await switchToWorkspace(homeWs);
          await page.waitForFunction(
            (ids) => ids.every((id) => Boolean(window.__terminalViews.get(id)?.wrapper.isConnected)),
            { timeout: 8000 },
            [siblingTerm, targetTerm],
          );
          await page.evaluate((id) => {
            const view = window.__terminalViews.get(id);
            view.wrapper.click();
            view.terminal.focus();
          }, siblingTerm);
          await page.waitForFunction(
            (ref) => window.__terminals().activeWindow === ref,
            { timeout: 5000 },
            shortRef(siblingTerm),
          );
          return landing();
        };
        const switchToWorkspace = async (key) => {
          await page.waitForFunction(
            (k) => Boolean(document.querySelector(`#tabs .tab[data-workspace-key="${k}"]`)),
            { timeout: 5000 },
            key,
          );
          // The strip re-renders on deltas: query + click in one frame (as Z does).
          await page.evaluate(
            (k) => document.querySelector(`#tabs .tab[data-workspace-key="${k}"]`)?.click(),
            key,
          );
          await page.waitForFunction(
            async (k) => (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey === k,
            { timeout: 5000 },
            key,
          );
        };
        const waitForTargetLanding = () =>
          page
            .waitForFunction(
              async ({ ref, ws }) =>
                (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey === ws &&
                window.__terminals().activeWindow === ref,
              { timeout: 8000 },
              { ref: shortRef(targetTerm), ws: homeWs },
            )
            .catch(() => { /* recorded with the diagnostic below */ });
        const landedOnTarget = (before, after) =>
          before.workspace === homeWs &&
          before.activeWindow === shortRef(siblingTerm) &&
          before.targetParent === "terminalWindows" &&
          after.workspace === homeWs &&
          after.activeWindow === shortRef(targetTerm) &&
          after.focused &&
          after.targetParent === "terminalWindows" &&
          JSON.stringify(after.master) === JSON.stringify(before.master) &&
          JSON.stringify(after.stack) === JSON.stringify(before.stack);
        const setActivity = (id, activityState) =>
          page.evaluate(
            async ({ id, activity }) => {
              const response = await fetch("/api/notifications/_test/agent-activity", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ id, state: activity }),
              });
              return response.status;
            },
            { id, activity: activityState },
          );
        const setTargetActivity = (activityState) => setActivity(targetTerm, activityState);
        const agentCardState = (id) =>
          page.evaluate(async (terminalId) => {
            const response = await fetch("/api/notifications?source=agent");
            const payload = await response.json();
            return payload.notifications.find((entity) => entity.id === `agent:${terminalId}`)?.state || null;
          }, id);
        // The target's live toast with this title. A just-answered alert's toast
        // can still be fading out (.dismissing, 180ms) under the same id, so
        // match the title and skip a fading one; the handle's click() is a real
        // pointer click at the toast's center, like page.click.
        const liveTargetToast = async (title, timeout) => {
          try {
            const handle = await page.waitForFunction(
              ({ selector, wanted }) =>
                [...document.querySelectorAll(selector)].find(
                  (toast) =>
                    !toast.classList.contains("dismissing") &&
                    toast.querySelector(".toast-title")?.textContent === wanted,
                ) || null,
              { timeout },
              { selector: toastSelector, wanted: title },
            );
            return handle.asElement();
          } catch {
            return null;
          }
        };

        // X1 — OS push, same workspace: the sibling is active, the deep link names
        // the stacked target. A workspace-only re-open restores the sibling.
        {
          const before = await focusSiblingAtHome();
          await page.evaluate((hash) => { location.hash = hash; }, openHash);
          await waitForTargetLanding();
          const after = await landing();
          record(
            "notif: an OS-push agent deep link focuses its stacked terminal (same workspace, layout kept)",
            landedOnTarget(before, after) && after.hash === "",
            JSON.stringify({ before, after }),
          );
        }

        // A second, empty workspace to be in when the alert is clicked.
        notifElsewhereWs = await page.evaluate(async () => {
          const created = await window.__workspaces.create({ name: "notif elsewhere" });
          return created && (created.id || (created.workspace && created.workspace.id));
        });
        if (!notifElsewhereWs) throw new Error("could not create the second workspace");

        // X2 — OS push from a DIFFERENT workspace: openWorkspace restores the
        // home workspace's remembered window (the sibling), so only an explicit
        // reveal lands on the target.
        {
          const before = await focusSiblingAtHome();
          await switchToWorkspace(notifElsewhereWs);
          const away = await page.evaluate(
            async () => (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey,
          );
          await page.evaluate((hash) => { location.hash = hash; }, openHash);
          await waitForTargetLanding();
          const after = await landing();
          record(
            "notif: an OS-push agent deep link from another workspace lands on its stacked terminal",
            away === notifElsewhereWs && landedOnTarget(before, after) && after.hash === "",
            JSON.stringify({ away, before, after }),
          );
        }

        // X3 — click the unified agent toast (a "waiting" alert for a terminal
        // outside the shown workspace: the global-center path, resolveDeepLink).
        {
          const before = await focusSiblingAtHome();
          await switchToWorkspace(notifElsewhereWs);
          await setTargetActivity("idle");
          await new Promise((resolve) => setTimeout(resolve, 30));
          const status = await setTargetActivity("waiting");
          const toast = await liveTargetToast("Agent waiting for input", 8000);
          if (toast) await toast.click().catch(() => { /* landing below records it */ });
          await waitForTargetLanding();
          const after = await landing();
          record(
            "notif: clicking an agent's waiting toast focuses its stacked terminal (not just the workspace)",
            status === 200 && Boolean(toast) && landedOnTarget(before, after),
            JSON.stringify({ status, toastShown: Boolean(toast), before, after }),
          );
          await setTargetActivity("idle");
        }

        // X4 — click the terminal inventory's "Work completed" toast: the
        // focused-app "done" alert (the unified path defers to it for a
        // work-complete outside the shown workspace). It fires only after the
        // inventory's finish debounce (AGENT_FINISH_TOAST_DEBOUNCE_MS, 8s).
        {
          const before = await focusSiblingAtHome();
          await switchToWorkspace(notifElsewhereWs);
          const status = await setTargetActivity("finished");
          const toast = await liveTargetToast("Work completed", 15000);
          if (toast) await toast.click().catch(() => { /* landing below records it */ });
          await waitForTargetLanding();
          const after = await landing();
          record(
            "notif: clicking the 'Work completed' toast focuses its stacked terminal (not just the workspace)",
            status === 200 && Boolean(toast) && landedOnTarget(before, after),
            JSON.stringify({ status, toastShown: Boolean(toast), before, after }),
          );
          await setTargetActivity("idle");
        }

        // X5 — the visit must not pass through the remembered sibling on its way
        // to the target: activating it for even one frame acknowledges (marks
        // read, recalls the OS push) the sibling's OWN pending alert unseen.
        {
          const before = await focusSiblingAtHome();
          await switchToWorkspace(notifElsewhereWs);
          await setActivity(siblingTerm, "idle");
          await setTargetActivity("idle");
          await new Promise((resolve) => setTimeout(resolve, 30));
          await setActivity(siblingTerm, "waiting");
          const status = await setTargetActivity("waiting");
          const toast = await liveTargetToast("Agent waiting for input", 8000);
          const siblingBefore = await agentCardState(siblingTerm);
          if (toast) await toast.click().catch(() => { /* landing below records it */ });
          await waitForTargetLanding();
          const after = await landing();
          // Let any acknowledgement POST the visit fired reach the store.
          await new Promise((resolve) => setTimeout(resolve, 400));
          const siblingAfter = await agentCardState(siblingTerm);
          record(
            "notif: visiting the target leaves a sibling's own pending agent alert unread",
            status === 200 &&
              Boolean(toast) &&
              landedOnTarget(before, after) &&
              Boolean(siblingBefore) &&
              siblingBefore !== "read" &&
              siblingAfter === siblingBefore,
            JSON.stringify({ status, toastShown: Boolean(toast), siblingBefore, siblingAfter, before, after }),
          );
          await setActivity(siblingTerm, "idle");
          await setTargetActivity("idle");
        }

        // X6 — a toast clicked over a page that covers the window pool (Plan;
        // Reviews until 3.16, whose plugin this server runs off) must hand the
        // screen back: landing the terminal underneath the page looks like
        // nothing happened.
        {
          const before = await focusSiblingAtHome();
          await switchToWorkspace(notifElsewhereWs);
          await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
          await page.evaluate(async () => (await import("/js/core/plugin-host.js")).pluginHost.pages.get("linear-plan")?.open());
          const pageOpened = await page
            .waitForFunction("!document.querySelector('#linearPlanView')?.hidden", { timeout: 8000 })
            .then(() => true, () => false);
          await setTargetActivity("idle");
          await new Promise((resolve) => setTimeout(resolve, 30));
          const status = await setTargetActivity("waiting");
          const toast = await liveTargetToast("Agent waiting for input", 8000);
          if (toast) await toast.click().catch(() => { /* landing below records it */ });
          await waitForTargetLanding();
          const after = await landing();
          const pageClosed = await page.evaluate(
            () =>
              Boolean(document.querySelector("#linearPlanView")?.hidden) &&
              Boolean(document.querySelector("#linearServiceNavigation")?.hidden),
          );
          record(
            "notif: an agent toast clicked over the Plan page closes it and lands on the terminal",
            pageOpened && status === 200 && Boolean(toast) && pageClosed && landedOnTarget(before, after),
            JSON.stringify({ pageOpened, status, toastShown: Boolean(toast), pageClosed, before, after }),
          );
          await setTargetActivity("idle");
        }
      } catch (e) {
        record(notifTargetCheck, false, e.message);
      } finally {
        // Leave the page as the later checks expect: no #open hash, no Plan
        // page, the target's and sibling's activity idle and their hot loops
        // (waiting or completion) cleared so the strip is empty again as the WAKE
        // section left it, no toast for them, the home workspace shown, and the
        // scratch workspace gone.
        await page
          .evaluate(async ({ terminalIds, homeWs, scratchWs }) => {
            const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const { workspaceSlice } = await import("/js/core/state.js");
            if ((location.hash || "").startsWith("#open=")) {
              history.replaceState(null, "", location.pathname + location.search);
            }
            if (document.querySelector("#linearPlanView") && !document.querySelector("#linearPlanView").hidden) {
              document.querySelector("#serviceBack")?.click();
            }
            for (const id of terminalIds.filter(Boolean)) {
              await fetch("/api/notifications/_test/agent-activity", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ id, state: "idle" }),
              });
              await fetch("/api/tasks/_test/hot-input", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ terminalId: id }),
              });
              document
                .querySelectorAll(`.toast[data-notification-id="agent:${id}"]`)
                .forEach((toast) => toast.remove());
            }
            if (homeWs && workspaceSlice.get().activeWorkspaceKey !== homeWs) {
              document.querySelector(`#tabs .tab[data-workspace-key="${homeWs}"]`)?.click();
              const deadline = Date.now() + 5000;
              while (workspaceSlice.get().activeWorkspaceKey !== homeWs && Date.now() < deadline) await sleep(50);
            }
            if (scratchWs) {
              try { await window.__workspaces.remove(scratchWs); } catch { /* already gone */ }
            }
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline) {
              const strip = document.querySelector("#wakeStrip");
              if (!strip || strip.hidden || !strip.querySelector(".wake-strip-hot-row, .wake-strip-task-row")) break;
              await sleep(50);
            }
          }, { terminalIds: [notifTargetTerm, notifSiblingTerm], homeWs: notifHomeWs, scratchWs: notifElsewhereWs })
          .catch(() => {});
      }
    }

    // ,u — the Slack notification walk. The widget's card list is the source, so
    // stub its endpoint and force a reconciliation poll through the widget's
    // read-only test handle, then assert the chord routes the OLDEST card:
    // the list arrives newest-first, so a naive "first card" implementation picks
    // the wrong one. Make that old card an exact DM reply to pin the whole ref —
    // preserving only its conversation id would quietly open the DM instead of
    // the intended thread. Asserting on slack:notification-open keeps this
    // independent of a Slack-configured server.
    try {
      await page.evaluate(() => {
        window.__slackOpened = [];
        window.addEventListener("slack:notification-open", (event) => {
          window.__slackOpened.push(event.detail?.ref || null);
        });
        const realFetch = window.fetch.bind(window);
        window.__restoreSlackFetch = () => { window.fetch = realFetch; };
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input?.url || "";
          // The stubbed "configured" widget also reaches for the directory; the
          // isolated server has no Slack, so answer that here too rather than
          // letting a 401 land in the final bad-response assertion.
          if (url.includes("/api/slack/messages/directory")) {
            return Promise.resolve(new Response(JSON.stringify({ users: [], channels: [] }),
              { status: 200, headers: { "content-type": "application/json" } }));
          }
          if (url.includes("/api/slack/notifications") && !url.includes("/stream")) {
            return Promise.resolve(new Response(JSON.stringify({
              configured: true,
              notifications: [
                { id: "CNEWER", label: "#newer", title: "newer", latestTs: "1710000900.000100",
                  ref: { conversationId: "CNEWER", ts: "1710000900.000100" } },
                { id: "DROBIN:1710000000.000100", type: "thread", label: "Thread replies",
                  title: "@Robin · thread", latestTs: "1710000100.000100", direct: true,
                  ref: { conversationId: "DROBIN", threadTs: "1710000000.000100",
                    ts: "1710000100.000100" } },
              ],
              channels: [],
            }), { status: 200, headers: { "content-type": "application/json" } }));
          }
          return realFetch(input, init);
        };
        void window.__slackWidget.refresh();
      });
      await page.waitForFunction(
        "document.querySelector('#slackCount')?.textContent === '2'",
        { timeout: 5000 },
      );
      await bareCommand("u");
      await page.waitForFunction("(window.__slackOpened || []).length > 0", { timeout: 5000 });
      const walk = await page.evaluate(() => ({
        opened: window.__slackOpened,
        messagesOpen: document.querySelector("#slackMessagesView")?.hidden === false,
      }));
      record(
        "slack: u opens the oldest DM thread notification at its exact reply",
        walk.opened[0]?.conversationId === "DROBIN" &&
          walk.opened[0]?.threadTs === "1710000000.000100" &&
          walk.opened[0]?.ts === "1710000100.000100" &&
          walk.messagesOpen,
        JSON.stringify(walk),
      );
      // (d) with Messages open the overlay ladder routes j into the
      // Messages page, never the workspace list — even with the list focused
      // underneath (isSlackMessagesOpen short-circuits before the list-key path).
      const dBefore = await page.evaluate(async () => {
        const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
        layoutSlice.set({ focus: "list" });
        workspaceSlice.set({ selectedWorkspaceIndex: 0 });
        return {
          wsIndex: workspaceSlice.get().selectedWorkspaceIndex,
          open: document.querySelector("#slackMessagesView")?.hidden === false,
        };
      });
      await page.keyboard.press("j");
      const dAfter = await page.evaluate(async () => {
        const { workspaceSlice } = await import("/js/core/state.js");
        return {
          wsIndex: workspaceSlice.get().selectedWorkspaceIndex,
          open: document.querySelector("#slackMessagesView")?.hidden === false,
        };
      });
      record(
        "list keys: Slack Messages owns j; the workspace row stays put",
        dBefore.open && dAfter.open && dAfter.wsIndex === dBefore.wsIndex,
        JSON.stringify({ dBefore, dAfter }),
      );
      // Restore the page for the final console assertion: the real fetch back and
      // the Messages view closed (it owns the keyboard while open).
      await page.evaluate(() => {
        window.__restoreSlackFetch?.();
        document.querySelector("#serviceBack")?.click();
      });
      await page.waitForFunction(
        "document.querySelector('#slackMessagesView')?.hidden !== false",
        { timeout: 5000 },
      ).catch(() => {});
    } catch (e) {
      record("slack: u opens the oldest DM thread notification at its exact reply", false, e.message);
      await page.evaluate(() => { window.__restoreSlackFetch?.(); }).catch(() => {});
    }

    // G9 — the FE integrations gate (phase 2 increment 2.9c,
    // core/integrations.js). This page's server runs on probe-lib's default
    // seed (the four credential-backed integrations on), so its four chips
    // show. A second server seeded through probe-lib {settings} with all four
    // OFF: its page keeps the four chips hidden and sends no request to their
    // poll routes (nor the Slack push stream), even on a focus return; `m`,
    // `?`, `z` and `a` toast "<Name> is off: enable it in Settings" and open
    // nothing, and Requests (seeded off too, so its plugin is off) loads no
    // /plugins/requests/ asset, leaving `r` unbound. Then Linear is turned on there
    // (PATCH /api/settings) and a config re-read (refreshIntegrations, what a
    // Connect runs) shows its chip and starts its poll without a reload. Then
    // a Linear Disconnect (the route, then frame.js's integration:disconnected
    // with its answer) turns it off and hides its chip across a config re-read
    // and a reload: no reconnect mark (2.9c's, retired by 2.10; a leftover one
    // is dropped at load), and Settings' PATCH turning it on shows it again.
    // Last, a page whose /api/config has no `integrations` (a server older
    // than 2.9b) keeps every chip, as before.
    {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const CHIPS = ["slackWidget", "linearWidget", "gmailWidget", "gcalWidget"];
      const chipState = (p) => p.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id)?.hidden])), CHIPS);
      const POLL_ROUTE = /^\/api\/(slack\/notifications|linear\/notifications|gmail\/notifications|gcal\/)/;
      const onCheck = "integrations on (the probe-lib default): the four chips show";
      try {
        const chips = await chipState(page);
        record(onCheck, CHIPS.every((id) => chips[id] === false), JSON.stringify(chips));
      } catch (e) {
        record(onCheck, false, e.message);
      }

      const offCheck = "integrations off (seeded settings): with the google, slack and linear clients run, the four chips stay hidden and nothing polls their routes";
      const keyCheck = "integrations off: `m` / `?` / `z` / `a` toast \"<Name> is off: enable it in Settings\" and open nothing";
      const requestsOffCheck = "integrations off: the requests plugin off, no /plugins/requests/ request leaves the page and `r` opens nothing";
      const connectCheck = "integrations: a config re-read (refreshIntegrations) that finds Linear on shows its chip and starts its poll";
      const reconnectCheck = "integrations: a Linear Disconnect hides its chip across a re-read and a reload (no reconnect mark; a leftover 2.9c mark is dropped); Linear on again shows it";
      let offContext = null;
      try {
        const offPort = await freePort();
        const offUrl = `http://127.0.0.1:${offPort}`;
        const offState = path.join(tmp.base, "state-off");
        const offWorkspaces = path.join(tmp.base, "workspaces-off");
        fs.mkdirSync(offState, { recursive: true });
        fs.mkdirSync(offWorkspaces, { recursive: true });
        const offServer = spawnProbeServer({
          dir: tmp.base,
          cwd: ROOT,
          keep: KEEP,
          env: {
            ...env,
            PORT: String(offPort),
            REPORT_VIEWER_STATE_DIR: offState,
            REPORT_VIEWER_WORKSPACES_DIR: offWorkspaces,
            REPORT_VIEWER_WORKTREES_ROOT: path.join(offState, "worktrees"),
            // A codex path, so the slack plugin's askSlack is on (its `?`)
            // on a machine without one; nothing here runs it.
            REPORT_VIEWER_REAL_CODEX: "/dev/null",
            // Requests off from the seed below, not this page's env line.
            SCRIPTORIUM_REQUESTS: undefined,
            REPORT_VIEWER_REQUESTS: undefined,
          },
          settings: {
            version: 1,
            integrations: {
              slack: { enabled: false },
              linear: { enabled: false },
              gmail: { enabled: false },
              gcal: { enabled: false },
              requests: { enabled: false },
            },
            onboarding: { completedAt: "2026-01-01T00:00:00.000Z" },
            migratedFrom: "probe-lib",
          },
        });
        await waitForProbeServer(offServer);
        await waitForHttp(`${offUrl}/api/config`, 15000);
        offContext = await browser.createBrowserContext();
        const offPage = await offContext.newPage();
        const offErrors = [];
        const offRequests = [];
        offPage.on("pageerror", (err) => offErrors.push(err.message));
        offPage.on("request", (request) => {
          const u = new URL(request.url());
          if (u.origin === offUrl) offRequests.push(u.pathname);
        });
        await offPage.setViewport({ width: 1440, height: 900 });
        await offPage.goto(offUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await offPage.waitForFunction(async () => Boolean((await import("/js/core/state.js")).workspaceSlice.get().config), { timeout: 8000 });
        // The slack and linear plugins' clients bind m, ? and z, a, and they and
        // the google plugin's start their chips: judged once they ran.
        const offPlugins = await offPage.evaluate(async () => (await window.__plugins.ready()).plugins);
        await offPage.bringToFront();
        await sleep(1500);
        // A focus return refreshes every widget (app.js refreshNotifWidgetsOnReturn).
        await offPage.evaluate(() => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await sleep(800);
        const chips = await chipState(offPage);
        const config = await offPage.evaluate(async () => (await import("/js/core/state.js")).workspaceSlice.get().config.integrations);
        const polled = offRequests.filter((p) => POLL_ROUTE.test(p));
        const offActive = ["google", "slack", "linear"].every((id) => offPlugins.some((p) => p.id === id && p.state === "active"));
        record(
          offCheck,
          offActive &&
            CHIPS.every((id) => chips[id] === true) &&
            ["slack", "linear", "gmail", "gcal"].every((id) => config?.[id]?.enabled === false) &&
            polled.length === 0 &&
            offRequests.includes("/api/config") &&
            offErrors.length === 0,
          JSON.stringify({ offActive, chips, polled, offErrors }),
        );

        await offPage.evaluate(() => document.querySelector("#keyboardSink")?.focus());
        const toastShown = (message) => offPage.waitForFunction(
          (msg) => [...document.querySelectorAll(".toast-notice")].some(
            (el) => el.querySelector(".toast-body")?.textContent === msg,
          ),
          { timeout: 5000 },
          message,
        ).then(() => true, () => false);
        // Each key must raise its own notice event (core/persistence.js
        // reportNotice, which toasts.js turns into the toast). toasts.js shows
        // one toast per distinct message per 10s, so `?` (after `m`) and `a`
        // (after `z`) are judged by their event, the first of each by its toast.
        await offPage.evaluate(() => {
          window.__g9Notices = [];
          window.addEventListener("app:notice", (event) => window.__g9Notices.push(event.detail?.message));
        });
        const pressAndNotice = async (key, message, { toast = false } = {}) => {
          const from = await offPage.evaluate(() => window.__g9Notices.length);
          await offPage.evaluate(() => document.querySelector("#keyboardSink")?.focus());
          await offPage.keyboard.press(key);
          const noticed = await offPage.waitForFunction(
            (n, msg) => window.__g9Notices.slice(n).includes(msg),
            { timeout: 5000 },
            from,
            message,
          ).then(() => true, () => false);
          return noticed && (!toast || await toastShown(message));
        };
        const toasts = {
          m: await pressAndNotice("m", "Slack is off: enable it in Settings", { toast: true }),
          "?": await pressAndNotice("?", "Slack is off: enable it in Settings"),
          z: await pressAndNotice("z", "Linear is off: enable it in Settings", { toast: true }),
          a: await pressAndNotice("a", "Linear is off: enable it in Settings"),
        };
        // `r` is unbound with the plugin off: pressed, it reaches nothing.
        await offPage.evaluate(() => document.querySelector("#keyboardSink")?.focus());
        await offPage.keyboard.press("r");
        await sleep(300);
        const opened = await offPage.evaluate(() => ({
          messages: document.querySelector("#slackMessagesView")?.hidden === false,
          askSlack: document.querySelector("#slackSearchView")?.hidden === false,
          plan: document.querySelector("#linearPlanView")?.hidden === false,
          inbox: document.querySelector("#linearInboxView")?.hidden === false,
          requests: document.querySelector("#requestsView")?.hidden === false,
        }));
        record(keyCheck, Object.values(toasts).every(Boolean) && Object.values(opened).every((v) => !v),
          JSON.stringify({ toasts, opened }));
        const requestsAssets = offRequests.filter((p) => p.startsWith("/plugins/requests/"));
        const requestsPlugin = await offPage.evaluate(async () =>
          (await import("/js/core/state.js")).workspaceSlice.get().config.plugins?.find((p) => p.id === "requests")?.state ?? null);
        record(requestsOffCheck, requestsPlugin === "off" && requestsAssets.length === 0 && !opened.requests,
          JSON.stringify({ requestsPlugin, requestsAssets, requests: opened.requests }));

        const before = offRequests.length;
        const patched = await offPage.evaluate(async () => {
          const response = await fetch("/api/settings", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ "integrations.linear.enabled": true }),
          });
          return response.status;
        });
        const adopted = await offPage.evaluate(async () => (await import("/js/core/integrations.js")).refreshIntegrations());
        await offPage.waitForFunction("document.querySelector('#linearWidget')?.hidden === false", { timeout: 5000 }).catch(() => {});
        await sleep(500);
        const after = await chipState(offPage);
        const linearPolls = offRequests.slice(before).filter((p) => p.startsWith("/api/linear/notifications"));
        const otherPolls = offRequests.slice(before).filter((p) => POLL_ROUTE.test(p) && !p.startsWith("/api/linear/"));
        record(
          connectCheck,
          patched === 200 && adopted === true && after.linearWidget === false &&
            after.slackWidget === true && after.gmailWidget === true && after.gcalWidget === true &&
            linearPolls.length > 0 && otherPolls.length === 0 && offErrors.length === 0,
          JSON.stringify({ patched, adopted, after, linearPolls, otherPolls, offErrors }),
        );

        // The Disconnect. frame.js posts it and then fires
        // integration:disconnected with the answer's settings; this does the
        // same (an unconfigured Linear has no Disconnect item to click).
        const MARK_KEY = "report-viewer-integration-reconnect-v1";
        const disconnected = await offPage.evaluate(async () => {
          const response = await fetch("/api/integrations/linear/disconnect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          });
          const data = await response.json().catch(() => ({}));
          if (response.ok && data.ok) {
            window.dispatchEvent(new CustomEvent("integration:disconnected", { detail: { id: "linear", settings: data.settings || null } }));
          }
          return { status: response.status, disabled: data.settings?.disabled || null };
        });
        const afterDisconnect = await offPage.evaluate(async (key) => ({
          enabled: (await import("/js/core/state.js")).workspaceSlice.get().config.integrations?.linear?.enabled,
          mark: localStorage.getItem(key),
        }), MARK_KEY);
        const reread = await offPage.evaluate(async () => (await import("/js/core/integrations.js")).refreshIntegrations());
        await sleep(300);
        const chipAfterReread = (await chipState(offPage)).linearWidget;
        // A browser that ran 2.9c may still hold a mark: the next load drops it.
        await offPage.evaluate((key) => localStorage.setItem(key, JSON.stringify(["linear"])), MARK_KEY);
        await offPage.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
        await offPage.waitForFunction(async () => Boolean((await import("/js/core/state.js")).workspaceSlice.get().config), { timeout: 8000 });
        await sleep(500);
        const afterReload = await offPage.evaluate(async (key) => ({
          enabled: (await import("/js/core/state.js")).workspaceSlice.get().config.integrations?.linear?.enabled,
          hidden: document.querySelector("#linearWidget")?.hidden,
          mark: localStorage.getItem(key),
          others: ["slackWidget", "gmailWidget", "gcalWidget"].map((id) => document.getElementById(id)?.hidden),
        }), MARK_KEY);
        const reenabled = await offPage.evaluate(async () => {
          const response = await fetch("/api/settings", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ "integrations.linear.enabled": true }),
          });
          const adoptedAgain = await (await import("/js/core/integrations.js")).refreshIntegrations();
          return { status: response.status, adoptedAgain };
        });
        await offPage.waitForFunction("document.querySelector('#linearWidget')?.hidden === false", { timeout: 5000 }).catch(() => {});
        const chipAfterOn = (await chipState(offPage)).linearWidget;
        record(
          reconnectCheck,
          disconnected.status === 200 && JSON.stringify(disconnected.disabled) === JSON.stringify(["integrations.linear.enabled"]) &&
            afterDisconnect.enabled === false && afterDisconnect.mark === null &&
            reread === true && chipAfterReread === true &&
            afterReload.enabled === false && afterReload.hidden === true && afterReload.mark === null &&
            afterReload.others.every((h) => h === true) &&
            reenabled.status === 200 && reenabled.adoptedAgain === true && chipAfterOn === false &&
            offErrors.length === 0,
          JSON.stringify({ disconnected, afterDisconnect, reread, chipAfterReread, afterReload, reenabled, chipAfterOn, offErrors }),
        );
      } catch (e) {
        for (const name of [offCheck, keyCheck, requestsOffCheck, connectCheck, reconnectCheck]) {
          if (!results.some((r) => r.name === name)) record(name, false, e.message);
        }
      } finally {
        await offContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }

      const oldCheck = "integrations: a config without the field (a server older than 2.9b) keeps the four chips";
      let oldContext = null;
      try {
        const realConfig = await (await fetch(`${url}/api/config`)).json();
        delete realConfig.integrations;
        oldContext = await browser.createBrowserContext();
        const oldPage = await oldContext.newPage();
        const oldErrors = [];
        oldPage.on("pageerror", (err) => oldErrors.push(err.message));
        await oldPage.setViewport({ width: 1440, height: 900 });
        await oldPage.setRequestInterception(true);
        oldPage.on("request", (request) => {
          if (request.isInterceptResolutionHandled()) return;
          if (new URL(request.url()).pathname === "/api/config") {
            request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(realConfig) });
          } else {
            request.continue();
          }
        });
        await oldPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await oldPage.waitForFunction(
          (ids) => ids.every((id) => document.getElementById(id)?.hidden === false),
          { timeout: 8000 },
          CHIPS,
        ).catch(() => {});
        const chips = await chipState(oldPage);
        record(oldCheck, CHIPS.every((id) => chips[id] === false) && oldErrors.length === 0, JSON.stringify({ chips, oldErrors }));
      } catch (e) {
        record(oldCheck, false, e.message);
      } finally {
        await oldContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // G10 — the FE plugin host (phase 3 increment 3.4, core/plugin-host.js +
    // plugin-loader.js). This page's server runs linear and slack (liveSetting
    // plugins: on unless an env =0), usage (its own row), requests
    // (SCRIPTORIUM_REQUESTS=1), ticket-worktrees (=1, 3.12) and report-watcher
    // (REPORTS_DIR set): plugins.ready settles with those active in manifest
    // order, no notice and no key conflict,
    // and the #topBarChips slot is boxless (display: contents) and holds the
    // requests ✦ toggle and nothing else. A page whose
    // /api/config has no `plugins` (a server older than 3.3) loads nothing and
    // records the one notice. A page whose config lists fictional plugins
    // (answered in page memory): the on one's stylesheet is linked, its client
    // imported and activated, its chip (widgets/chip.js: the neutral chip-*
    // names plus its own <id>-widget/-toggle hooks, no linear-* class since
    // 3.25) mounted in the slot, its free key bound and a key it shares with the
    // legacy owner refused (first wins, listed); a cold #open=<its source>:…
    // deep link waits for plugins:ready and reaches its opener; a client with
    // no activate() is a failed status plus one error toast; one that
    // registers then throws, or never settles (the 5s bound), is failed with
    // its chip and registrations dropped; an off plugin is never fetched; and a deep link to a source nothing opens falls through
    // once ready (the hash cleared, that notification marked read).
    {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const noneCheck = "plugins: with google, linear, usage, slack, requests, ticket-worktrees and report-watcher on, plugins.ready settles with all seven active (no notice, no conflict) " +
        "and the boxless chip slot holds only #requestsToggle (the usage bar keeps its own #usageBar)";
      try {
        const status = await page.evaluate(async () => {
          const ready = await window.__plugins.ready();
          const slot = document.getElementById("topBarChips");
          return {
            ready,
            slotChildren: slot ? [...slot.children].map((el) => `${el.id}:${el.dataset.chipOwner || ""}`) : null,
            display: slot ? getComputedStyle(slot).display : null,
          };
        });
        record(noneCheck, status.ready?.ready === true
          && JSON.stringify(status.ready.plugins.map((p) => [p.id, p.state])) === JSON.stringify([["google", "active"], ["linear", "active"], ["usage", "active"], ["slack", "active"], ["requests", "active"], ["ticket-worktrees", "active"], ["report-watcher", "active"]])
          && status.ready.notices.length === 0 && status.ready.conflicts.length === 0
          && JSON.stringify(status.slotChildren) === JSON.stringify(["requestsToggle:requests"]) && status.display === "contents",
        JSON.stringify(status));
      } catch (e) {
        record(noneCheck, false, e.message);
      }

      const oldCheck = "plugins: a config without the field (a server older than 3.3) loads nothing and records \"restart the server to load integrations\"";
      let oldContext = null;
      try {
        const realConfig = await (await fetch(`${url}/api/config`)).json();
        delete realConfig.plugins;
        oldContext = await browser.createBrowserContext();
        const oldPage = await oldContext.newPage();
        const oldErrors = [];
        oldPage.on("pageerror", (err) => oldErrors.push(err.message));
        await oldPage.setViewport({ width: 1440, height: 900 });
        await oldPage.setRequestInterception(true);
        oldPage.on("request", (request) => {
          if (request.isInterceptResolutionHandled()) return;
          if (new URL(request.url()).pathname === "/api/config") {
            request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(realConfig) });
          } else {
            request.continue();
          }
        });
        await oldPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await oldPage.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
        const status = await oldPage.evaluate(() => window.__plugins.ready());
        record(oldCheck, status.ready === true && status.plugins.length === 0
          && JSON.stringify(status.notices) === JSON.stringify(["restart the server to load integrations"]) && oldErrors.length === 0,
        JSON.stringify({ status, oldErrors }));
      } catch (e) {
        record(oldCheck, false, e.message);
      } finally {
        await oldContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }

      const loadCheck = "plugins: an on plugin's stylesheet is linked, its client activated, its chip mounted in the slot with the neutral chip-* names and no linear-* class";
      const keyCheck = "plugins: its free key runs; a key an earlier plugin holds is refused (first wins) and listed as a conflict";
      const slackOffCheck = "plugins: with the slack plugin not in the list (off), no Slack client, module or stream is fetched, none of its markup is in the page and m opens nothing";
      const openCheck = "plugins: a cold #open=<source>:… deep link waits for plugins:ready and reaches that source's opener";
      const failCheck = "plugins: a client with no activate() is a failed status and one error toast; an off plugin is never fetched";
      const fallCheck = "plugins: once ready, a deep link to a source nothing opens falls through (hash cleared, the notification marked read)";
      const dropCheck = "plugins: a client that registers then throws, or never settles (the 5s bound), is failed with its chip and registrations dropped, and plugins.ready still settles";
      let pluginContext = null;
      try {
        const realConfig = await (await fetch(`${url}/api/config`)).json();
        realConfig.plugins = [
          // Binds m first (the slack plugin's key since 3.21; slack is not in
          // this list), so acme-notes' m is the conflict.
          { id: "acme-early", state: "on", client: "/plugins/acme-early/client/index.js", styles: null, features: {} },
          { id: "acme-notes", state: "on", client: "/plugins/acme-notes/client/index.js", styles: "/plugins/acme-notes/styles.css", features: {} },
          { id: "acme-broken", state: "on", client: "/plugins/acme-broken/client/index.js", styles: null, features: {} },
          { id: "acme-half", state: "on", client: "/plugins/acme-half/client/index.js", styles: null, features: {} },
          { id: "acme-hang", state: "on", client: "/plugins/acme-hang/client/index.js", styles: null, features: {} },
          { id: "acme-off", state: "off", client: "/plugins/acme-off/client/index.js", styles: "/plugins/acme-off/styles.css", features: {} },
        ];
        const CLIENT = [
          "export async function activate(host) {",
          "  await new Promise((resolve) => setTimeout(resolve, 300));",
          '  host.topbar.addChip({ id: "acme-notes", order: 1, build: ({ createChip }) => {',
          '    const chip = createChip({ id: "acme-notes", title: "Acme notes", glyph: "<svg viewBox=\\"0 0 24 24\\" width=\\"14\\" height=\\"14\\"></svg>",',
          '      dropdown: { label: "Acme notes", render: (el) => { el.innerHTML = "<div class=\\"chip-empty\\">Nothing</div>"; } }, hidden: false });',
          "    chip.setCount(3);",
          "    return chip.root;",
          "  } });",
          '  window.__acmeBound = host.keys.bind({ key: "x", run: () => { window.__acmeKeys = (window.__acmeKeys || 0) + 1; } });',
          '  window.__acmeConflict = host.keys.bind({ key: "m", run: () => { window.__acmeStoleM = true; } });',
          '  host.notifications.onOpen("acme-notes", (ref) => { window.__acmeOpened = ref; return true; });',
          "}",
          "",
        ].join("\n");
        const requested = [];
        const fetched = [];
        const acks = [];
        pluginContext = await browser.createBrowserContext();
        const pluginPage = await pluginContext.newPage();
        const pluginErrors = [];
        pluginPage.on("pageerror", (err) => pluginErrors.push(err.message));
        await pluginPage.setViewport({ width: 1440, height: 900 });
        await pluginPage.setRequestInterception(true);
        pluginPage.on("request", (request) => {
          if (request.isInterceptResolutionHandled()) return;
          const pathname = new URL(request.url()).pathname;
          fetched.push(pathname);
          if (pathname.startsWith("/plugins/")) requested.push(pathname);
          if (pathname === "/api/config") {
            request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(realConfig) });
          } else if (pathname === "/plugins/acme-early/client/index.js") {
            request.respond({ status: 200, contentType: "text/javascript",
              body: 'export function activate(host) {\n  host.keys.bind({ key: "m", run: () => { window.__acmeEarlyM = (window.__acmeEarlyM || 0) + 1; } });\n}\n' });
          } else if (pathname === "/plugins/acme-notes/client/index.js") {
            request.respond({ status: 200, contentType: "text/javascript", body: CLIENT });
          } else if (pathname === "/plugins/acme-notes/styles.css") {
            request.respond({ status: 200, contentType: "text/css", body: ".acme-notes-widget { outline: 2px solid rgb(1, 2, 3); }\n" });
          } else if (pathname === "/plugins/acme-broken/client/index.js") {
            request.respond({ status: 200, contentType: "text/javascript", body: "export const nothing = 1;\n" });
          } else if (pathname === "/plugins/acme-half/client/index.js" || pathname === "/plugins/acme-hang/client/index.js") {
            const id = pathname.split("/")[2];
            const chip = `host.topbar.addChip({ id: "${id}", order: 2, build: ({ createChip }) => createChip({ id: "${id}", title: "x", glyph: "", hidden: false }).root });`;
            const tail = id === "acme-half" ? 'throw new Error("half-way on purpose");' : "await new Promise(() => {});";
            request.respond({ status: 200, contentType: "text/javascript",
              body: `export async function activate(host) {\n  ${chip}\n  host.keys.bind({ key: "n", run() {} });\n  ${tail}\n}\n` });
          } else if (pathname === "/api/notifications/ack") {
            acks.push(JSON.parse(request.postData() || "{}"));
            request.respond({ status: 200, contentType: "application/json", body: "{\"ok\":true}" });
          } else {
            request.continue();
          }
        });
        await pluginPage.goto(`${url}/#open=${encodeURIComponent("acme-notes:note-42")}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await pluginPage.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
        const early = await pluginPage.evaluate(() => ({ opened: window.__acmeOpened ?? null, hash: location.hash }));
        const status = await pluginPage.evaluate(() => window.__plugins.ready());
        await pluginPage.waitForFunction("window.__acmeOpened !== undefined", { timeout: 3000 }).catch(() => {});
        const loaded = await pluginPage.evaluate(() => {
          const chip = document.querySelector("#topBarChips > #acme-notesWidget");
          const link = document.querySelector('link[rel="stylesheet"][data-plugin="acme-notes"]');
          return {
            chip: Boolean(chip),
            visible: Boolean(chip && !chip.hidden && chip.getBoundingClientRect().width > 0),
            rootClasses: chip?.className || "",
            toggleClasses: chip?.querySelector("button")?.className || "",
            countClasses: chip?.querySelector("#acme-notesCount")?.className || "",
            dropdownClasses: chip?.querySelector("#acme-notesDropdown")?.className || "",
            linearClasses: chip ? [chip, ...chip.querySelectorAll("*")].flatMap((el) => [...el.classList]).filter((c) => c.startsWith("linear-")) : [],
            count: chip?.querySelector("#acme-notesCount")?.textContent || "",
            link: link?.getAttribute("href") || null,
            outline: chip ? getComputedStyle(chip).outlineColor : null,
            opened: window.__acmeOpened ?? null,
            hash: location.hash,
            toasts: document.querySelector("#toastStack")?.textContent || "",
          };
        });
        record(loadCheck, loaded.chip && loaded.visible && /\bchip\b/.test(loaded.rootClasses) && /\bacme-notes-widget\b/.test(loaded.rootClasses)
          && /\bchip-toggle\b/.test(loaded.toggleClasses) && /\bacme-notes-toggle\b/.test(loaded.toggleClasses)
          && /\bchip-count\b/.test(loaded.countClasses) && /\bchip-dropdown\b/.test(loaded.dropdownClasses)
          && loaded.linearClasses.length === 0 && loaded.count === "3"
          && loaded.link === "/plugins/acme-notes/styles.css" && loaded.outline === "rgb(1, 2, 3)"
          && status.plugins.find((p) => p.id === "acme-notes")?.state === "active", JSON.stringify({ loaded, status }));
        await pluginPage.evaluate(() => {
          document.activeElement?.blur?.();
          document.getElementById("keyboardSink")?.focus();
        });
        await pluginPage.keyboard.press("x");
        await sleep(100);
        const keys = await pluginPage.evaluate(() => ({ count: window.__acmeKeys ?? 0, bound: window.__acmeBound, refused: window.__acmeConflict,
          stole: Boolean(window.__acmeStoleM), conflicts: window.__plugins.status().conflicts }));
        record(keyCheck, keys.count === 1 && keys.bound === true && keys.refused === false && !keys.stole
          && keys.conflicts.some((c) => c.kind === "key" && c.id === "m" && c.owner === "acme-notes"), JSON.stringify(keys));
        await pluginPage.keyboard.press("m");
        await sleep(200);
        const slackOff = await pluginPage.evaluate(async () => {
          const { pluginHost } = await import("/js/core/plugin-host.js");
          return {
            chip: document.querySelector("#slackWidget")?.hidden === false,
            nav: document.querySelector("#slackServiceNavigation")?.hidden === false,
            messages: document.querySelector("#slackMessagesView")?.hidden === false,
            page: Boolean(pluginHost.pages.get("slack-messages")),
            opener: Boolean(pluginHost.openers.get("slack")),
            service: Boolean(pluginHost.services.get("slack.notifications")),
            mOwner: pluginHost.keys.match("m")?.owner ?? null,
            earlyM: window.__acmeEarlyM ?? 0,
            // 4.28b: the slack plugin's markup renders only from its client.
            markup: ["slackMessagesPageTitle", "slackServiceNavigation", "slackWidget", "slackSearchView", "slackMessagesView",
              "slackMessagesSearchOverlay", "slackMessageWakeDialog", "slackMessageImageLightbox"].filter((id) => document.getElementById(id)),
          };
        });
        const slackFetched = fetched.filter((pathname) => pathname.startsWith("/plugins/slack/") || pathname.startsWith("/js/slack-")
          || pathname === "/api/slack/notifications/stream");
        record(slackOffCheck, slackFetched.length === 0 && !slackOff.chip && !slackOff.nav && !slackOff.messages && slackOff.markup.length === 0 && !slackOff.page
          && !slackOff.opener && !slackOff.service && slackOff.mOwner === "acme-early" && slackOff.earlyM === 1,
          JSON.stringify({ slackFetched, slackOff }));
        record(openCheck, early.opened === null && loaded.opened === "note-42" && loaded.hash === "", JSON.stringify({ early, opened: loaded.opened, hash: loaded.hash }));
        const broken = status.plugins.find((p) => p.id === "acme-broken");
        record(failCheck, broken?.state === "failed" && /activate/.test(broken.error)
          && loaded.toasts.includes("Couldn't load the acme-broken integration")
          && !status.plugins.some((p) => p.id === "acme-off") && !requested.some((p) => p.startsWith("/plugins/acme-off/"))
          && pluginErrors.length === 0, JSON.stringify({ broken, requested, pluginErrors, toasts: loaded.toasts.slice(0, 200) }));
        await pluginPage.evaluate(() => {
          location.hash = `#open=${encodeURIComponent("acme-ghost:ghost-1")}`;
        });
        await pluginPage.waitForFunction("location.hash === ''", { timeout: 3000 }).catch(() => {});
        await sleep(100);
        const fell = await pluginPage.evaluate(() => location.hash);
        record(fallCheck, fell === "" && acks.some((a) => a.id === "acme-ghost:ghost-1" && a.command === "read" && a.widgetId === "global-center"),
          JSON.stringify({ fell, acks }));
        const dropped = await pluginPage.evaluate(() => ({
          chips: [...document.querySelectorAll("#topBarChips > [data-chip-owner]")].map((el) => el.dataset.chipOwner),
          plugins: window.__plugins.status().plugins.filter((p) => p.id === "acme-half" || p.id === "acme-hang"),
        }));
        const half = dropped.plugins.find((p) => p.id === "acme-half");
        const hang = dropped.plugins.find((p) => p.id === "acme-hang");
        record(dropCheck, status.ready === true && dropped.chips.join() === "acme-notes"
          && half?.state === "failed" && /half-way on purpose/.test(half.error) && half.dropped?.chips === 1 && half.dropped?.keys === 1
          && hang?.state === "failed" && /did not load within 5s/.test(hang.error) && hang.dropped?.chips === 1 && hang.dropped?.keys === 1
          && loaded.toasts.includes("Couldn't load the acme-half integration") && loaded.toasts.includes("Couldn't load the acme-hang integration"),
        JSON.stringify(dropped));
      } catch (e) {
        for (const name of [loadCheck, keyCheck, slackOffCheck, openCheck, failCheck, fallCheck, dropCheck]) record(name, false, e.message);
      } finally {
        await pluginContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // G11 — the rendering primitive (core/html.js over /vendor/lit-html, phase
    // 4 increment 4.31b): a template renders into a container, an interpolated
    // string is text (markup in it never becomes an element), `nothing` (lit's
    // symbol) renders nothing and clears a slot that held content, and a
    // re-render with a new value keeps the same focused input.
    {
      const htmlCheck =
        "core/html.js renders a lit-html template: values are text, `nothing` is empty, a re-render keeps the focused node";
      try {
        const r = await page.evaluate(async () => {
          const { html, nothing, render } = await import("/js/core/html.js");
          const host = document.createElement("div");
          host.id = "g11-html-host";
          document.body.append(host);
          try {
            const view = (label, extra) => html`<p class="g11-label">${label}</p>${extra}<input class="g11-input" .value=${label}>`;
            render(view("<img src=x onerror=window.__g11=1>", nothing), host);
            const first = {
              text: host.querySelector(".g11-label")?.textContent,
              hostText: host.textContent,
              children: host.childElementCount,
              imgs: host.querySelectorAll("img").length,
              inputs: host.querySelectorAll("input").length,
            };
            const input = host.querySelector(".g11-input");
            input.focus();
            render(view("second", html`<b class="g11-extra">extra</b>`), host);
            const second = {
              text: host.querySelector(".g11-label")?.textContent,
              extra: host.querySelector(".g11-extra")?.textContent,
              sameInput: host.querySelector(".g11-input") === input,
              focusKept: document.activeElement === input,
              value: input.value,
            };
            render(view("third", nothing), host);
            return {
              nothingType: typeof nothing,
              first,
              second,
              cleared: host.querySelector(".g11-extra") === null && host.childElementCount === 2,
              stillFocused: document.activeElement === input,
              fired: window.__g11 === 1,
            };
          } finally {
            host.remove();
          }
        });
        const ok =
          r.nothingType === "symbol" &&
          r.first.text === "<img src=x onerror=window.__g11=1>" && r.first.hostText === r.first.text &&
          r.first.children === 2 && r.first.imgs === 0 && r.first.inputs === 1 &&
          r.second.text === "second" && r.second.extra === "extra" && r.second.sameInput && r.second.focusKept &&
          r.second.value === "second" && r.cleared && r.stillFocused && !r.fired;
        record(htmlCheck, ok, JSON.stringify(r));
      } catch (e) {
        record(htmlCheck, false, e.message);
      }
    }

    // G11b — keyed rows (core/html.js renderKeyed, 4.31c): each item keeps its
    // element by key, so a row inserted above the focused one, a reorder, and
    // the focused row moving to the end or the front keep the focused input
    // node, its typed text and its caret (the focused row itself never moves);
    // a gone key's row is removed and a duplicate key throws.
    {
      const keyedCheck =
        "core/html.js renderKeyed keeps each row's node by key: an insert above, a reorder and the focused row moving keep focus, text and caret";
      try {
        const r = await page.evaluate(async () => {
          const { html, nothing, render, renderKeyed } = await import("/js/core/html.js");
          const host = document.createElement("ul");
          host.id = "g11b-keyed-host";
          host.append(document.createElement("li"));
          document.body.append(host);
          try {
            const rows = (items) => renderKeyed(host, items, {
              key: (item) => item.id,
              tag: "li",
              update: (element, item) => {
                element.dataset.id = item.id;
                render(html`<span>${item.name}</span>${item.edit ? html`<input class="g11b-input" .value=${item.name}>` : nothing}`, element);
              },
            });
            const [a, b, c, z] = [{ id: "a", name: "A" }, { id: "b", name: "B", edit: true }, { id: "c", name: "C" }, { id: "z", name: "Z" }];
            const order = () => [...host.children].map((element) => element.dataset.id).join("");
            rows([a, b, c]);
            const first = { order: order(), stale: host.querySelectorAll("li:not([data-id])").length };
            const rowB = host.querySelector('[data-id="b"]');
            const input = rowB.querySelector("input");
            input.focus();
            input.value = "Bxyz";
            input.setSelectionRange(2, 2);
            const kept = () => ({
              sameRow: host.querySelector('[data-id="b"]') === rowB,
              sameInput: rowB.querySelector("input") === input,
              focused: document.activeElement === input,
              value: input.value,
              caret: input.selectionStart,
            });
            rows([z, a, b, c]);
            const above = { order: order(), ...kept() };
            rows([c, z, a, b]);
            const last = { order: order(), ...kept() };
            rows([b, a, c, z]);
            const front = { order: order(), ...kept() };
            rows([b, c]);
            const removed = { order: order(), count: host.childElementCount, ...kept() };
            let duplicate = "";
            try {
              rows([b, b]);
            } catch (error) {
              duplicate = error.message;
            }
            return { first, above, last, front, removed, duplicate };
          } finally {
            host.remove();
          }
        });
        const held = (step) => step.sameRow && step.sameInput && step.focused && step.value === "Bxyz" && step.caret === 2;
        const ok =
          r.first.order === "abc" && r.first.stale === 0 &&
          r.above.order === "zabc" && held(r.above) &&
          r.last.order === "czab" && held(r.last) &&
          r.front.order === "bacz" && held(r.front) &&
          r.removed.order === "bc" && r.removed.count === 2 && held(r.removed) &&
          /duplicate key b/.test(r.duplicate);
        record(keyedCheck, ok, JSON.stringify(r));
      } catch (e) {
        record(keyedCheck, false, e.message);
      }
    }

    // G12 — the key table (phase 4 increment 4.33, core/keymap.js): `,` then
    // `?` opens the key help from NORMAL mode, listing the core rows by group
    // and a plugin's key (the requests plugin's r); Escape closes it, and `,`
    // `?` toggles it open and closed again; the empty state names the key.
    // Then the hash router (core/router.js): "#view=requests" opens the
    // requests console and is consumed, "#view=workspace" hands the screen
    // back, and an unknown name opens nothing.
    {
      const helpCheck = "key help: , then ? opens it in NORMAL mode with core and plugin keys by group; Escape and , ? close it";
      const helpOpen = "!document.querySelector('#keymapHelp').hidden";
      const helpShut = "document.querySelector('#keymapHelp').hidden";
      try {
        await page.evaluate(async () => {
          const { setVimMode } = await import("/js/window.js");
          setVimMode("normal");
          const sink = document.querySelector("#keyboardSink");
          const a = document.activeElement;
          if (a && a.blur && a !== sink) a.blur();
          sink?.focus();
        });
        await leaderChord("?");
        await page.waitForFunction(helpOpen, { timeout: 3000 });
        const shown = await page.evaluate(() => ({
          groups: [...document.querySelectorAll("#keymapHelp .keymap-help-group h3")].map((h) => h.textContent),
          rows: [...document.querySelectorAll("#keymapHelp [data-binding]")].map((row) => row.dataset.binding),
          requests: document.querySelector('#keymapHelp [data-binding="requests:r"]')?.textContent.replace(/\s+/g, " ").trim() || null,
          focusInside: document.querySelector("#keymapHelp").contains(document.activeElement),
          empty: document.querySelector("#emptyWorkspace")?.textContent.replace(/\s+/g, " ") || "",
        }));
        await page.keyboard.press("j");
        const stillOpen = await page.evaluate(helpOpen);
        await page.keyboard.press("Escape");
        await page.waitForFunction(helpShut, { timeout: 3000 });
        await leaderChord("?");
        await page.waitForFunction(helpOpen, { timeout: 3000 });
        await leaderChord("?");
        await page.waitForFunction(helpShut, { timeout: 3000 });
        const ok =
          ["Modes", "Windows", "Workspaces", "Commands", "Pages", "Help"].every((group) => shown.groups.includes(group)) &&
          ["normal.edit", "command.picker", "leader.workspace", "leader.help", "requests:r"].every((id) => shown.rows.includes(id)) &&
          /Requests/.test(shown.requests || "") && /requests/.test(shown.requests || "") &&
          shown.focusInside && stillOpen && /, then \? for every key/.test(shown.empty);
        record(helpCheck, ok, JSON.stringify({ ...shown, rows: shown.rows.length, stillOpen }));
      } catch (e) {
        record(helpCheck, false, e.message);
      }

      const routeCheck = "hash router: #view=requests opens the console and is consumed, #view=workspace hands the screen back, an unknown view opens nothing";
      const consoleShown = "(() => { const v = document.querySelector('#requestsView'); return v && !v.hidden && !v.classList.contains('hidden'); })()";
      const consoleHidden = "(() => { const v = document.querySelector('#requestsView'); return !v || v.hidden || v.classList.contains('hidden'); })()";
      try {
        await page.evaluate(() => { window.location.hash = "#view=requests"; });
        await page.waitForFunction(consoleShown, { timeout: 5000 });
        const opened = await page.evaluate(() => ({ hash: window.location.hash, href: window.location.href }));
        await page.evaluate(() => { window.location.hash = "#view=workspace"; });
        await page.waitForFunction(consoleHidden, { timeout: 5000 });
        await page.evaluate(() => { window.location.hash = "#view=acme-nowhere"; });
        await page.waitForFunction("window.location.hash === ''", { timeout: 3000 });
        const after = await page.evaluate(async () => {
          const { pluginHost } = await import("/js/core/plugin-host.js");
          return {
            open: pluginHost.pages.list().filter((entry) => typeof entry.isOpen === "function" && entry.isOpen()).map((entry) => entry.id),
            status: document.querySelector("#status")?.textContent || "",
          };
        });
        record(routeCheck, opened.hash === "" && !opened.href.includes("#view=") && after.open.length === 0,
          JSON.stringify({ opened, after }));
      } catch (e) {
        record(routeCheck, false, e.message);
      }
    }

    // G13 — accessibility and theme (phase 4 increment 4.36), in its own
    // browser context (its own localStorage, never the focused tab): the
    // sidebar is a navigation landmark of per-date lists; the theme is dark by
    // default, Settings → Display switches it to light (the token overrides,
    // the xterm palette, stored) and to system (following the OS live), and a
    // stored light paints before <body> exists (index.html's pre-paint); the
    // notification permission is never asked on load or on the first keypress
    // or press, only by Settings' "Enable desktop notifications" or the
    // blocked toast's button of that name (never as that toast appears), and a
    // granted or denied decision is only shown. A stubbed Notification counts
    // the asks.
    {
      const navCheck = "a11y: the sidebar is a navigation landmark holding one list per date group (no half-built tree)";
      const themeCheck = "theme: dark by default; Settings → Display sets light (token overrides, xterm palette, viewport, stored), system follows the OS live, and a stored light paints before <body>";
      const askCheck = "notifications: no permission prompt on load or the first keypress or press; Enable desktop notifications asks once; granted and denied are never asked";
      const blockedCheck = "notifications: the blocked toast asks nothing as it appears; its Enable desktop notifications button asks once; denied shows it with no button and its click asks nothing";
      let a11yContext = null;
      try {
        a11yContext = await browser.createBrowserContext();
        const a11yErrors = [];
        const openA11yPage = async (permission) => {
          const p = await a11yContext.newPage();
          p.on("console", (msg) => {
            const text = msg.text();
            if (VERBOSE) process.stdout.write(`    [a11y.console.${msg.type()}] ${text}\n`);
            if (msg.type() === "error" && !isAllowed(text)) a11yErrors.push(text);
          });
          p.on("pageerror", (err) => a11yErrors.push(`pageerror: ${err.message}`));
          await p.setViewport({ width: 1440, height: 900 });
          await p.evaluateOnNewDocument((initial) => {
            Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
            const originalFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
              const raw = typeof input === "string" ? input : input?.url || "";
              if (new URL(raw, window.location.href).pathname === "/api/usage") {
                return Promise.resolve(new Response(JSON.stringify({ codex: {}, claude: {} }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }));
              }
              return originalFetch(input, init);
            };
            // Each data-theme write on <html>, and whether <body> existed yet.
            window.__themeMarks = [];
            new MutationObserver((records) => {
              for (const record of records) {
                if (record.target === document.documentElement) {
                  window.__themeMarks.push({ theme: record.target.getAttribute("data-theme"), body: Boolean(document.body) });
                }
              }
            }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-theme"] });
            window.__permissionAsks = 0;
            function StubNotification() {}
            StubNotification.permission = initial;
            StubNotification.requestPermission = () => {
              window.__permissionAsks += 1;
              StubNotification.permission = "granted";
              return Promise.resolve("granted");
            };
            Object.defineProperty(window, "Notification", { configurable: true, value: StubNotification });
          }, permission);
          await p.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
          await p.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15_000 });
          return p;
        };
        // The first keypress and the first press, as a user's would arrive.
        const firstGestures = async (p) => {
          await p.keyboard.press("Shift");
          await p.evaluate(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
          await new Promise((resolve) => setTimeout(resolve, 150));
          return p.evaluate(() => window.__permissionAsks);
        };
        const openDisplay = async (p) => {
          await p.waitForFunction(() => document.querySelector("#settingsToggle")?.hidden === false, { timeout: 8000 });
          if (await p.evaluate(() => document.querySelector("#settingsPage")?.hidden !== false)) {
            await p.click("#settingsToggle");
          }
          await p.waitForSelector('#settingsPageBody [data-section="display"] select[data-act="theme"]', { timeout: 8000 });
        };
        const themeState = (p) => p.evaluate(async () => {
          const { buildTerminalTheme } = await import("/js/core/constants.js");
          const { terminalViews } = await import("/js/core/state.js");
          const root = getComputedStyle(document.documentElement);
          const terminal = buildTerminalTheme();
          let stored = null;
          try { stored = localStorage.getItem("report-viewer-theme-v1"); } catch { /* none */ }
          return {
            attr: document.documentElement.getAttribute("data-theme"),
            base: root.getPropertyValue("--base").trim(),
            surface0: root.getPropertyValue("--surface-0").trim(),
            muted: root.getPropertyValue("--text-muted").trim(),
            scheme: root.colorScheme,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            terminal: [terminal.background, terminal.black, terminal.brightBlack, terminal.white, terminal.brightWhite].join(" "),
            select: document.querySelector('#settingsPageBody select[data-act="theme"]')?.value ?? null,
            stored,
            // The open terminals' xterm background (app.js re-themes them),
            // and what shows under their last whole row.
            views: [...terminalViews.values()].map((view) => view.terminal?.options?.theme?.background ?? null),
            viewports: [...terminalViews.values()].map((view) => {
              const viewport = view.terminal?.element?.querySelector(".xterm-viewport");
              return viewport ? getComputedStyle(viewport).backgroundColor : null;
            }),
          };
        });
        const notificationsState = (p) => p.evaluate(() => {
          const field = document.querySelector('#settingsPageBody [data-section="display"] [data-notifications]');
          return {
            state: field?.dataset.notifications ?? null,
            button: field?.querySelector('[data-act="notifications-enable"]')?.textContent ?? null,
            tag: field?.querySelector(".settings-tag")?.textContent ?? null,
            asks: window.__permissionAsks,
          };
        });

        const mainPage = await openA11yPage("default");
        const nav = await mainPage.evaluate(() => {
          const tree = document.querySelector("#tree");
          const rows = [...tree.querySelectorAll(".workspace-row")];
          const lists = [...tree.querySelectorAll(":scope > ul")];
          return {
            tag: tree.tagName,
            role: tree.getAttribute("role"),
            label: tree.getAttribute("aria-label"),
            treeRoles: document.querySelectorAll('[role="tree"], [role="treeitem"]').length,
            rows: rows.length,
            inItems: rows.filter((row) => row.parentElement?.matches("li.tree-item") &&
              row.parentElement.parentElement?.matches('ul.tree-list[role="list"]') &&
              row.parentElement.parentElement.parentElement === tree).length,
            headed: lists.filter((list) => list.previousElementSibling?.matches(".date-group") &&
              list.previousElementSibling.textContent === list.getAttribute("aria-label")).length,
            lists: lists.length,
            groups: tree.querySelectorAll(".date-group").length,
            listStyle: lists[0] ? getComputedStyle(lists[0]).listStyleType : null,
            current: tree.querySelectorAll('[aria-current="true"]').length,
            currentOpen: tree.querySelectorAll('.open-file[aria-current="true"]').length,
            open: tree.querySelectorAll(".open-file").length,
          };
        });
        record(navCheck,
          nav.role === "navigation" && nav.label === "Workspaces" && nav.treeRoles === 0 &&
            nav.rows >= 1 && nav.inItems === nav.rows && nav.lists >= 1 && nav.headed === nav.lists &&
            nav.groups === nav.lists && nav.listStyle === "none" && nav.current === nav.open && nav.currentOpen === nav.open && nav.open <= 1 &&
            a11yErrors.length === 0,
          JSON.stringify({ nav, a11yErrors }));

        const asksAfterGestures = await firstGestures(mainPage);
        await openDisplay(mainPage);
        const dark = await themeState(mainPage);
        await mainPage.select('#settingsPageBody select[data-act="theme"]', "light");
        await mainPage.waitForFunction(() => document.documentElement.dataset.theme === "light", { timeout: 3000 });
        const light = await themeState(mainPage);
        await mainPage.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
        await mainPage.select('#settingsPageBody select[data-act="theme"]', "system");
        await mainPage.waitForFunction(() => document.documentElement.dataset.theme === "dark", { timeout: 3000 });
        const systemDark = await themeState(mainPage);
        await mainPage.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
        await mainPage.waitForFunction(() => document.documentElement.dataset.theme === "light", { timeout: 3000 });
        const systemLight = await themeState(mainPage);
        await mainPage.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
        await mainPage.select('#settingsPageBody select[data-act="theme"]', "light");
        await mainPage.reload({ waitUntil: "domcontentloaded" });
        await mainPage.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15_000 });
        const reloaded = await mainPage.evaluate(() => ({ marks: window.__themeMarks, attr: document.documentElement.dataset.theme }));
        const MOCHA = "#1e1e2e #45475a #585b70 #bac2de #a6adc8";
        const LATTE = "#eff1f5 #3a3d5a #494c66 #acb0be #bcc0cc";
        record(themeCheck,
          dark.attr === "dark" && dark.stored === null && dark.select === "dark" && dark.base === "#1e1e2e" &&
            dark.views.length >= 1 && dark.views.every((bg) => bg === "#1e1e2e") && light.views.every((bg) => bg === "#eff1f5") &&
            dark.viewports.length >= 1 && dark.viewports.every((bg) => bg === "rgb(0, 0, 0)") &&
            light.viewports.length === dark.viewports.length && light.viewports.every((bg) => bg === "rgba(0, 0, 0, 0)") &&
            systemDark.views.every((bg) => bg === "#1e1e2e") &&
            dark.muted === "#979db6" && dark.scheme === "dark" && dark.terminal === MOCHA &&
            light.attr === "light" && light.stored === "light" && light.base === "#eff1f5" && light.surface0 === "#ccd0da" &&
            light.muted === "#545770" && light.scheme === "light" && light.bodyBg === "rgb(239, 241, 245)" && light.terminal === LATTE &&
            systemDark.attr === "dark" && systemDark.stored === "system" && systemDark.base === "#1e1e2e" &&
            systemLight.attr === "light" && systemLight.base === "#eff1f5" &&
            reloaded.attr === "light" && reloaded.marks[0]?.theme === "light" && reloaded.marks[0]?.body === false &&
            a11yErrors.length === 0,
          JSON.stringify({ dark, light, systemDark, systemLight, reloaded, a11yErrors }));

        // After the reload the stub is back at "default" (never asked yet).
        const asksAfterReload = await firstGestures(mainPage);
        await openDisplay(mainPage);
        const before = await notificationsState(mainPage);
        await mainPage.click('#settingsPageBody [data-act="notifications-enable"]');
        await mainPage.waitForSelector('#settingsPageBody [data-notifications="granted"]', { timeout: 3000 });
        const enabled = await notificationsState(mainPage);
        await mainPage.close();
        const decided = {};
        for (const permission of ["granted", "denied"]) {
          const p = await openA11yPage(permission);
          const asks = await firstGestures(p);
          await openDisplay(p);
          decided[permission] = { asks, ...(await notificationsState(p)) };
          await p.close();
        }
        record(askCheck,
          asksAfterGestures === 0 && asksAfterReload === 0 &&
            before.state === "default" && before.button === "Enable desktop notifications" && before.asks === 0 &&
            enabled.state === "granted" && enabled.asks === 1 && enabled.button === null && enabled.tag === "on" &&
            decided.granted.asks === 0 && decided.granted.state === "granted" && decided.granted.button === null &&
            decided.denied.asks === 0 && decided.denied.state === "denied" && decided.denied.button === null &&
            /blocked/.test(decided.denied.tag || "") && a11yErrors.length === 0,
          JSON.stringify({ asksAfterGestures, asksAfterReload, before, enabled, decided, a11yErrors }));

        // The blocked toast (an OS alert, the calendar reminder's, that the
        // permission stops; document.hasFocus is false here, as when the
        // reminder fires): raised by showSystemNotification itself.
        const blocked = {};
        for (const permission of ["default", "denied"]) {
          const p = await openA11yPage(permission);
          await firstGestures(p);
          blocked[permission] = await p.evaluate(async () => {
            const { showSystemNotification } = await import("/js/notifications/toasts.js");
            const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
            const asks = window.__permissionAsks;
            showSystemNotification({ title: "Standup in 5 minutes", body: "A fictional reminder" });
            await settle();
            const toast = [...document.querySelectorAll("#toastStack .toast")]
              .find((el) => el.querySelector(".toast-title")?.textContent === "System notifications are off");
            const shown = {
              found: Boolean(toast),
              actions: toast ? [...toast.querySelectorAll(".toast-action")].map((button) => button.textContent) : null,
              asksOnShow: window.__permissionAsks - asks,
            };
            (toast?.querySelector(".toast-action") || toast)?.click();
            await settle();
            return { ...shown, asksAfterClick: window.__permissionAsks - asks, permission: Notification.permission, dismissed: toast ? toast.classList.contains("dismissing") || !toast.isConnected : null };
          });
          await p.close();
        }
        record(blockedCheck,
          blocked.default.found && blocked.default.asksOnShow === 0 &&
            JSON.stringify(blocked.default.actions) === '["Enable desktop notifications"]' &&
            blocked.default.asksAfterClick === 1 && blocked.default.permission === "granted" && blocked.default.dismissed === true &&
            blocked.denied.found && blocked.denied.asksOnShow === 0 && JSON.stringify(blocked.denied.actions) === "[]" &&
            blocked.denied.asksAfterClick === 0 && blocked.denied.permission === "denied" && blocked.denied.dismissed === true && a11yErrors.length === 0,
          JSON.stringify({ blocked, a11yErrors }));
      } catch (e) {
        for (const name of [navCheck, themeCheck, askCheck, blockedCheck]) {
          if (!results.some((r) => r.name === name)) record(name, false, e.message);
        }
      } finally {
        await a11yContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // E1d — a dead /api/config shows the full-page boot error (message +
    // remediation), not an empty shell. Its own browser context: the request
    // never reaches the server, and the main page's state stays untouched.
    {
      const bootCheck = "a dead /api/config shows the full-page boot error";
      let bootContext = null;
      try {
        bootContext = await browser.createBrowserContext();
        const bootPage = await bootContext.newPage();
        const bootErrors = [];
        bootPage.on("pageerror", (err) => bootErrors.push(err.message));
        await bootPage.setViewport({ width: 1440, height: 900 });
        await bootPage.setRequestInterception(true);
        bootPage.on("request", (request) => {
          if (request.isInterceptResolutionHandled()) return;
          if (new URL(request.url()).pathname === "/api/config") request.abort("connectionrefused");
          else request.continue();
        });
        await bootPage.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await bootPage.waitForSelector("#bootError", { timeout: 8000 });
        const boot = await bootPage.evaluate(() => {
          const el = document.querySelector("#bootError");
          const rect = el.getBoundingClientRect();
          return {
            role: el.getAttribute("role"),
            title: el.querySelector(".boot-error-title")?.textContent || null,
            message: el.querySelector(".boot-error-message")?.textContent || null,
            hint: el.querySelector(".boot-error-hint")?.textContent || null,
            reload: el.querySelector(".boot-error-reload")?.textContent || null,
            covers: rect.width >= window.innerWidth - 1 && rect.height >= window.innerHeight - 1,
            onTop: document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)?.closest("#bootError") === el,
          };
        });
        record(
          bootCheck,
          boot.role === "alert" &&
            /^Couldn't reach the server/.test(boot.message || "") &&
            boot.hint === "Is the server running? npm start in the checkout; logs in .logs/" &&
            boot.reload === "Reload" &&
            boot.covers &&
            boot.onTop &&
            bootErrors.length === 0,
          JSON.stringify({ ...boot, bootErrors }),
        );
      } catch (e) {
        record(bootCheck, false, e.message);
      } finally {
        await bootContext?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }

    // A — no console errors / bad responses throughout (checked last)
    const allErr = [...consoleErrors, ...badResponses.map((r) => `bad response: ${r}`)];
    record("zero console errors / bad responses", allErr.length === 0,
      allErr.length ? allErr.slice(0, 8).join(" | ") : "");
  } catch (e) {
    record("harness ran to completion", false, e.message);
    if (serverLog) process.stdout.write(`\n--- server log ---\n${serverLog.slice(-2000)}\n`);
  } finally {
    await cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n  ${results.length - failed.length}/${results.length} checks passed\n`);
  reportChecks("probe-fe-smoke", results);
  if (failed.length) {
    process.stdout.write(`  ✗ SMOKE FAILED: ${failed.map((f) => f.name).join("; ")}\n\n`);
    process.exit(1);
  }
  process.stdout.write(`  ✓ SMOKE PASSED\n\n`);
  process.exit(0);
}

main().catch((e) => {
  console.error("smoke harness crashed:", e);
  process.exit(1);
});
