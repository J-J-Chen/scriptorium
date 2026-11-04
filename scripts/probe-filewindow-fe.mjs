#!/usr/bin/env node
// Headless FE probe for the file-picker feature: the picker overlay opens (,c +
// the 📁 button), the directory tree lists + expands, picking a file spawns a
// rendered window (markdown/text/image) as master, close works, and a picked
// file persists across reload as a workspace `file` item. Boots a fully isolated
// server with
// FILE_ROOTS pinned to a throwaway fixture tree; the live :3777 server is never
// touched.
//
// Usage: node scripts/probe-filewindow-fe.mjs [--keep] [--verbose]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, launchBrowser, spawnProbeServer, tmpDir, waitForProbeServer } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
const VERBOSE = argv.includes("--verbose");
const ALLOWED_CONSOLE = [/favicon\.ico/i, /Failed to load resource: the server responded with a status of 404/i];

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server not ready at ${url}`);
}
function mkTemp() {
  // Reaped (the server, its daemons and Chrome live under it) unless --keep.
  const base = tmpDir("fw", { reap: true, keep: KEEP });
  const state = path.join(base, "state");
  const workspaces = path.join(base, "workspaces");
  const files = path.join(base, "files"); // the workspace dir the picker browses
  const project = path.join(base, "project"); // isolated default project dir
  for (const d of [state, workspaces, files, project, path.join(files, "sub")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(files, "doc.md"), "# Picked Doc\n\nMarker ZPICK77. ![pic](a.png)\n");
  fs.writeFileSync(path.join(files, "notes.txt"), "plain text marker ZTEXT55\n");
  fs.writeFileSync(path.join(files, "a.png"), PNG);
  fs.writeFileSync(path.join(files, "sub", "inner.md"), "# Inner\n\nMarker ZINNER22.\n");
  return { base, state, workspaces, files, project };
}

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok });
  process.stdout.write(`  ${ok ? "✓" : "✗"} ${name}${detail ? "  — " + detail : ""}\n`);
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
    // Isolate the default project dir to a throwaway one (like smoke): the
    // picker and new terminals start there when a workspace has no base dir,
    // and the default (the home dir, or an .env.local line's dir) sits outside
    // this probe's FILE_ROOTS — every picker list 403s without this.
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: tmp.project,
    REPORT_VIEWER_FILE_ROOTS: `${tmp.base}:${os.tmpdir()}`,
    SLACK_APP_TOKEN: "", SLACK_RELAY_URL: "", SLACK_RELAY_TOKEN: "", SLACK_API_TOKEN: "", SLACK_API_KEY: "",
    LINEAR_API_KEY: "", LINEAR_API_TOKEN: "",
    REPORT_VIEWER_NOTIF_OS: "0",
  };
  process.stdout.write(`\nfile-window FE  (port ${port}, tmp ${tmp.base})\n`);
  // probe-lib spawn: tmp.base in argv (the pkill below matches the server
  // too), exit hook + orphan guard unless --keep.
  const server = spawnProbeServer({ dir: tmp.base, cwd: ROOT, env, keep: KEEP });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  let browser;
  const consoleErrors = [];
  const badResponses = [];
  const cleanup = async () => {
    if (browser) await browser.close().catch(() => {});
    if (!KEEP) {
      server.kill("SIGKILL");
      // Ptyhost daemons outlive their server by design — pkill this run's
      // unique tmp dir so they don't leak (the 2026-07-06 pty-exhaustion
      // incident; same backstop probe-lib uses).
      await new Promise((resolve) => {
        const pkill = spawn("pkill", ["-f", tmp.base], { stdio: "ignore" });
        pkill.on("exit", resolve);
        pkill.on("error", resolve);
      });
      try { fs.rmSync(tmp.base, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      process.stdout.write(`\n[--keep] ${url}; tmp ${tmp.base}\n`);
    }
  };

  try {
    await waitForProbeServer(server); // its OWN listen line, not any 200
    await waitForHttp(`${url}/api/config`, 15000);
    browser = await launchBrowser({
      // Profile under tmp.base: Chrome's argv names the dir, so the orphan
      // guard / pkill -f <tmp> end it if this probe is SIGKILLed mid-test.
      // --keep leaves tmp.base unregistered: the profile gets its own reaped dir.
      dir: KEEP ? undefined : tmp.base,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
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
    page.on("response", (resp) => {
      const u = resp.url();
      if (u.startsWith(url) && resp.status() >= 400 && !/favicon\.ico/i.test(u)) {
        badResponses.push(`${resp.status()} ${u.slice(url.length)}`);
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });

    // The picker reveals its panel immediately then loads the directory async,
    // so always wait for rows before interacting (deterministic in the probe).
    const waitPickerRows = () =>
      page.waitForFunction("document.querySelectorAll('#filePickerList .file-picker-row').length > 0", { timeout: 6000 });
    const ensurePickerOpen = async () => {
      const hidden = await page.$eval("#filePicker", (el) => el.hidden);
      if (hidden) await page.click("#pickerButton");
      await page.waitForFunction("!document.querySelector('#filePicker').hidden", { timeout: 4000 });
      await waitPickerRows();
    };
    const pickByName = async (name) => {
      await ensurePickerOpen();
      await page.waitForFunction(
        `[...document.querySelectorAll('#filePickerList .file-picker-row .file-picker-name')].some(e => e.textContent === ${JSON.stringify(name)})`,
        { timeout: 6000 },
      );
      await page.evaluate((n) => {
        const row = [...document.querySelectorAll("#filePickerList .file-picker-row")]
          .find((r) => r.querySelector(".file-picker-name")?.textContent === n);
        row?.click();
      }, name);
      await page.waitForFunction("document.querySelector('#filePicker').hidden", { timeout: 4000 });
    };
    const filePaneOrder = () =>
      page.evaluate(() => ({
        master: document.querySelector("#masterRegion .file-window-title")?.textContent || "",
        stack: [...document.querySelectorAll("#terminalWindows .file-window-title")].map((el) => el.textContent || ""),
      }));
    const waitForStoredMaster = () =>
      page.waitForFunction(
        `(() => {
          const workspaceKey = document.querySelector('#tabs .tab.active')?.dataset.workspaceKey;
          const fileId = document.querySelector('#masterRegion .file-window')?.dataset.fileId;
          const saved = JSON.parse(localStorage.getItem('report-viewer-state-v1') || '{}');
          return saved.masterWindowByWorkspace?.[workspaceKey]?.type === 'file' &&
            saved.masterWindowByWorkspace?.[workspaceKey]?.fileId === fileId;
        })()`,
        { timeout: 4000 },
      );

    // Seed a workspace rooted at the fixture files dir (so the picker browses
    // it). It becomes the active workspace. Since the workspace-config feature
    // (2026-06-25) the picker starts at `baseTerminalDir || defaultDir` — the
    // workspace `dir` is a scratch dir the picker deliberately skips — so set
    // baseTerminalDir explicitly (the store's create accepts it).
    await page.evaluate(async (filesDir) => {
      const created = await window.__workspaces.create({ name: "Files WS", dir: filesDir, baseTerminalDir: filesDir });
      return created && (created.id || (created.workspace && created.workspace.id));
    }, tmp.files);
    await page.waitForFunction("!!document.querySelector('#tabs .tab.active[data-workspace-key]')", { timeout: 10000 });

    // 1 — picker opens via the 📁 button and lists the workspace dir.
    try {
      await ensurePickerOpen();
      const names = await page.$$eval("#filePickerList .file-picker-row .file-picker-name", (els) => els.map((e) => e.textContent));
      record("picker opens + lists workspace dir", names.includes("doc.md") && names.includes("sub"), names.join(","));
    } catch (e) {
      record("picker opens + lists workspace dir", false, e.message);
    }

    // 1b — devicons: each row icon uses the .nf (Nerd Font) span; doc.md gets the
    // markdown glyph (U+F48A) and sub/ the folder glyph (U+F07B), verbatim from
    // nvim-web-devicons.
    try {
      const cps = await page.evaluate(() => {
        const cp = (name) => {
          const row = [...document.querySelectorAll("#filePickerList .file-picker-row")]
            .find((r) => r.querySelector(".file-picker-name")?.textContent === name);
          const icon = row?.querySelector(".file-picker-icon.nf");
          return icon && icon.textContent ? icon.textContent.codePointAt(0).toString(16) : null;
        };
        return { md: cp("doc.md"), dir: cp("sub") };
      });
      record("devicon glyphs render (md U+f48a, folder U+f07b)", cps.md === "f48a" && cps.dir === "f07b", JSON.stringify(cps));
    } catch (e) {
      record("devicon glyphs render", false, e.message);
    }


    // 2 — bare `c` toggles the picker closed, then open again (list reloaded).
    // (The picker list is focused here — a non-input — so `c` routes through the
    // global command dispatcher; the `,` leader no longer prefixes it.)
    try {
      await page.keyboard.press("c");
      await page.waitForFunction("document.querySelector('#filePicker').hidden", { timeout: 4000 });
      await page.keyboard.press("c");
      await page.waitForFunction("!document.querySelector('#filePicker').hidden", { timeout: 4000 });
      await waitPickerRows();
      record("c toggles the picker", true);
    } catch (e) {
      record("c toggles the picker", false, e.message);
    }

    // 3 — pick a markdown file → a file window renders it as master.
    try {
      await pickByName("doc.md");
      await page.waitForFunction(
        "/ZPICK77/.test(document.querySelector('#masterRegion .file-window-markdown')?.innerText || '')",
        { timeout: 8000 },
      );
      record("picked .md renders as the master window", true);
    } catch (e) {
      const html = await page.$eval("#masterRegion", (el) => el.innerHTML.slice(0, 160)).catch(() => "(none)");
      record("picked .md renders as the master window", false, `master="${html}" ${e.message}`);
    }

    // 3b — its relative image was rewritten through the gated content endpoint.
    try {
      const src = await page.$eval("#masterRegion .file-window-markdown img", (el) => el.getAttribute("src")).catch(() => "");
      record("relative md image routes through /api/files/content", /\/api\/files\/content\?path=/.test(src), src);
    } catch (e) {
      record("relative md image routes through /api/files/content", false, e.message);
    }

    // 3c — bare Enter pops a file window out just like a terminal (the window is
    // active here, not the workspace list). File-window's normal
    // `position:relative` is declared after the generic pop-out rule, so assert
    // the computed fixed positioning and viewport bounds rather than merely
    // checking that the class was added.
    try {
      await page.click("#masterRegion .file-window");
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "document.querySelector('#masterRegion .file-window')?.classList.contains('window-popped')",
        { timeout: 4000 },
      );
      const geometry = await page.$eval("#masterRegion .file-window", (file) => {
        const body = file.querySelector(".file-window-body");
        const rect = file.getBoundingClientRect();
        const bodyRect = body?.getBoundingClientRect();
        const centered =
          Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) <= 2 &&
          Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2) <= 2;
        const contained =
          rect.left >= 0 &&
          rect.top >= 0 &&
          rect.right <= window.innerWidth &&
          rect.bottom <= window.innerHeight;
        return {
          position: getComputedStyle(file).position,
          centered,
          contained,
          bodyFits: Boolean(
            bodyRect && bodyRect.bottom <= rect.bottom + 1 && bodyRect.right <= rect.right + 1,
          ),
          rect: `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}×${Math.round(rect.height)}`,
        };
      });
      record(
        "Enter centers a Markdown file pop-out without clipping",
        geometry.position === "fixed" && geometry.centered && geometry.contained && geometry.bodyFits,
        JSON.stringify(geometry),
      );
    } catch (e) {
      record("Enter centers a Markdown file pop-out without clipping", false, e.message);
    } finally {
      const popped = await page
        .$eval("#masterRegion .file-window", (el) => el.classList.contains("window-popped"))
        .catch(() => false);
      if (popped) {
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          "!document.querySelector('#masterRegion .file-window')?.classList.contains('window-popped')",
          { timeout: 4000 },
        ).catch(() => {});
      }
    }

    // 3c — a direct PNG is a file window (not a binary download), loads its
    // bytes through the gated endpoint, and opens a full-size image viewer.
    try {
      await pickByName("a.png");
      await page.waitForFunction(
        `(() => {
          const image = document.querySelector('#masterRegion .file-window-image img');
          return image?.complete && image.naturalWidth > 0 && /\\/api\\/files\\/content\\?path=/.test(image.currentSrc);
        })()`,
        { timeout: 8000 },
      );
      await page.click("#masterRegion .file-window-image img");
      await page.waitForFunction(
        `(() => {
          const lightbox = document.querySelector('#imageLightbox');
          const image = document.querySelector('#lightboxImage');
          return lightbox && !lightbox.hidden && image?.complete && image.naturalWidth > 0 && Number(getComputedStyle(lightbox).zIndex) > 62;
        })()`,
        { timeout: 4000 },
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction("document.querySelector('#imageLightbox').hidden", { timeout: 4000 });

      // Keep the remaining persistence/count assertions focused on the two
      // document windows they intentionally exercise.
      await page.click("#masterRegion .file-window .window-close");
      await page.waitForFunction("!document.querySelector('.file-window-image')", { timeout: 4000 });
      record("picked .png opens a direct image viewer", true);
    } catch (e) {
      record("picked .png opens a direct image viewer", false, e.message);
    }

    // 6 — open a text file too → a second file window exists.
    try {
      await pickByName("notes.txt");
      await page.waitForFunction(
        "/ZTEXT55/.test([...document.querySelectorAll('.file-window-text')].map(e=>e.innerText).join(''))",
        { timeout: 8000 },
      );
      const count = await page.$$eval(".file-window", (els) => els.length);
      record("picked .txt renders as a second file window", count === 2, `file windows=${count}`);
    } catch (e) {
      record("picked .txt renders as a second file window", false, e.message);
    }

    // 7 — A file picked last is intentionally master/left. Its position must
    // survive reload rather than falling back to the server's item order
    // (which makes the first-picked report replace it on the left).
    try {
      const before = await filePaneOrder();
      await waitForStoredMaster();
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
      await page.waitForFunction("document.querySelectorAll('.file-window').length >= 2", { timeout: 10000 });
      const after = await filePaneOrder();
      record(
        "file-browser left/right order survives refresh",
        before.master === "notes.txt" && before.stack.join("|") === "doc.md" &&
          after.master === before.master && after.stack.join("|") === before.stack.join("|"),
        `${JSON.stringify(before)} → ${JSON.stringify(after)}`,
      );
    } catch (e) {
      record("file-browser left/right order survives refresh", false, e.message);
    }

    // 8 — The explicit ⇄ swap is another route to the same placement state.
    // Preserve it too, so a manually promoted "gaps" file remains left of a
    // "report" file after refresh.
    try {
      await page.click("#terminalWindows .file-window .window-swap");
      await page.waitForFunction(
        "document.querySelector('#masterRegion .file-window-title')?.textContent === 'doc.md'",
        { timeout: 4000 },
      );
      const before = await filePaneOrder();
      await waitForStoredMaster();
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
      await page.waitForFunction("document.querySelectorAll('.file-window').length >= 2", { timeout: 10000 });
      const after = await filePaneOrder();
      record(
        "explicit file-window swap survives refresh",
        before.master === "doc.md" && before.stack.join("|") === "notes.txt" &&
          after.master === before.master && after.stack.join("|") === before.stack.join("|"),
        `${JSON.stringify(before)} → ${JSON.stringify(after)}`,
      );
    } catch (e) {
      record("explicit file-window swap survives refresh", false, e.message);
    }

    // 8b — a mousedown on a stacked file window makes it the active window
    // (filewindow.js asks window.js through core/bus.js's window:activate).
    try {
      const stacked = "#terminalWindows .file-window";
      const focusedNow = () => page.$eval(stacked, (el) => el.classList.contains("window-focused"));
      await page.click("#masterRegion .file-window .file-window-body");
      await page.waitForFunction(
        "document.querySelector('#masterRegion .file-window')?.classList.contains('window-focused')",
        { timeout: 4000 },
      );
      const before = await focusedNow();
      await page.click(`${stacked} .file-window-body`);
      await page.waitForFunction(
        `document.querySelector('${stacked}')?.classList.contains('window-focused')`,
        { timeout: 4000 },
      );
      const masterStill = await page.$eval("#masterRegion .file-window", (el) => el.classList.contains("window-focused"));
      record("a mousedown on a stacked file window makes it the active window", !before && !masterStill,
        `before=${before} masterStill=${masterStill}`);
    } catch (e) {
      record("a mousedown on a stacked file window makes it the active window", false, e.message);
    }

    // 9 — close (X) on a file window removes it.
    try {
      const before = await page.$$eval(".file-window", (els) => els.length);
      await page.click(".file-window .window-close");
      await page.waitForFunction(`document.querySelectorAll('.file-window').length === ${before - 1}`, { timeout: 4000 });
      record("close (X) removes a file window", true, `${before}→${before - 1}`);
    } catch (e) {
      record("close (X) removes a file window", false, e.message);
    }

    // 10 — "/" fuzzy mode: recursively find a nested file and open it.
    try {
      await ensurePickerOpen();
      await page.keyboard.press("/");
      await page.waitForFunction("!document.querySelector('#filePickerFilter').hidden", { timeout: 4000 });
      await page.type("#filePickerFilter", "inner");
      await page.waitForFunction(
        "[...document.querySelectorAll('#filePickerList .file-picker-name')].some(e => /inner\\.md/.test(e.textContent))",
        { timeout: 4000 },
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        "/ZINNER22/.test([...document.querySelectorAll('.file-window-markdown')].map(e=>e.innerText).join(''))",
        { timeout: 8000 },
      );
      record("/ fuzzy finds + opens a nested file", true);
    } catch (e) {
      record("/ fuzzy finds + opens a nested file", false, e.message);
    }

    // 11 — the ".." up-directory row navigates to the parent (run last: it
    // changes the picker cwd).
    try {
      await ensurePickerOpen();
      const hasUp = await page.$eval("#filePickerList .file-picker-row.file-picker-updir .file-picker-name", (el) => el.textContent).catch(() => null);
      const cwdBefore = await page.$eval("#filePickerPath", (el) => el.textContent);
      await page.click("#filePickerList .file-picker-row.file-picker-updir");
      await page.waitForFunction(`document.querySelector('#filePickerPath').textContent !== ${JSON.stringify(cwdBefore)}`, { timeout: 4000 });
      const names = await page.$$eval("#filePickerList .file-picker-row .file-picker-name", (els) => els.map((e) => e.textContent));
      record("'..' up-row navigates to the parent dir", hasUp === ".." && names.includes("files"), `up=${hasUp} parentHasFiles=${names.includes("files")}`);
    } catch (e) {
      record("'..' up-row navigates to the parent dir", false, e.message);
    }

    const allErr = [...consoleErrors, ...badResponses.map((r) => `bad response: ${r}`)];
    record("zero console errors / bad responses", allErr.length === 0, allErr.slice(0, 6).join(" | "));
  } catch (e) {
    record("harness ran to completion", false, e.message);
    if (serverLog) process.stdout.write(`\n--- server log ---\n${serverLog.slice(-1500)}\n`);
  } finally {
    await cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n  ${results.length - failed.length}/${results.length} checks passed\n`);
  if (failed.length) {
    process.stdout.write(`  ✗ FILE-WINDOW FE FAILED: ${failed.map((f) => f.name).join("; ")}\n\n`);
    process.exit(1);
  }
  process.stdout.write(`  ✓ FILE-WINDOW FE PASSED\n\n`);
  process.exit(0);
}
main().catch((e) => {
  console.error("file-window probe crashed:", e);
  process.exit(1);
});
