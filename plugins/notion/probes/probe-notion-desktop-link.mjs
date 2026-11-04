// probe-notion-desktop-link.mjs — POST /api/notion/open on an isolated server
// (the notion plugin's integration probe): a Notion page link opens the Notion
// DESKTOP app (server/notion-desktop-link.js through the platform's openApp).
// The URL rules, the opener, the guard and the route's options are pinned pure
// in probe-notion-links.
//
// An isolated bootProbeServer (REPORT_VIEWER_NOTIF=0, _NOTIF_OS=0) with
// REPORT_VIEWER_NOTION_DESKTOP_OPEN=1 and REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG
// under a reaped tmpDir fixture dir: the seam is the only way the plugin's guard
// lets an isolated instance on, and the route then records its argv and never
// runs `open`. Pins: the plugin on; 415 for text/plain, form-urlencoded, a JSON
// array and a body-less POST; 400 for a missing or non-string url and for every
// link that is not a Notion page (nothing recorded); the exact recorded argv
// per page link, unknown body keys ignored; the URL never echoed back. A second
// boot drops the log seam: the guard keeps the plugin off, so the route is the
// host's 503 stub (the answer the page falls back to the https link on), with
// a recording `open` shim first on PATH so even a regressed guard runs the
// shim, never Notion.app.
//
// Never touches the live :3777 server or Notion.app. macOS only (the plugin's
// platforms: elsewhere it is unavailable).
// Run: node plugins/notion/probes/probe-notion-desktop-link.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { bootProbeServer, check, finish, requireNeeds, tmpDir } from "../../../scripts/probe-lib.mjs";

requireNeeds(["macos"]);

const PAGE_ID = "0123456789abcdef0123456789abcdef";
const VIEW_ID = "fedcba9876543210fedcba9876543210";
const PAGE_URL = `https://www.notion.so/acme/Launch-plan-${PAGE_ID}`;
const DEEP_LINK = `notion://app.notion.com/p/acme/Launch-plan-${PAGE_ID}?deepLinkOpenNewTab=true`;

const fixtureRoot = tmpDir("notion-desktop-link", { reap: true });
const openLog = path.join(fixtureRoot, "notion-open.log");
for (const dir of ["app", "reports", "workspaces"]) fs.mkdirSync(path.join(fixtureRoot, dir));

const readLog = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const logLines = (file) => readLog(file).split("\n").filter(Boolean).map((line) => JSON.parse(line));

async function post(port, { body, contentType = "application/json" } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/notion/open`, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": contentType }, body }),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* reported through `text` */
  }
  return { status: response.status, json, text };
}
const postJson = (port, value) => post(port, { body: JSON.stringify(value) });

let harness = null;
try {
  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_NOTIF: "0",
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_TASKS: "0",
      REPORT_VIEWER_NOTION_DESKTOP_OPEN: "1",
      REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG: openLog,
      SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(fixtureRoot, "app"),
      REPORTS_DIR: path.join(fixtureRoot, "reports"),
      REPORT_VIEWER_WORKSPACES_DIR: path.join(fixtureRoot, "workspaces"),
    },
  });
  const { port } = harness;

  const pluginRow = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/plugins`);
    return (await response.json())?.plugins?.find((plugin) => plugin.id === "notion") ?? null;
  };
  {
    const row = await pluginRow();
    check("the notion plugin is on (=1 and the _LOG seam) and registered",
      row?.state === "on" && row.registered === true, JSON.stringify(row));
  }

  for (const [name, request] of [
    ["text/plain", { body: JSON.stringify({ url: PAGE_URL }), contentType: "text/plain" }],
    ["form-urlencoded", { body: `url=${encodeURIComponent(PAGE_URL)}`, contentType: "application/x-www-form-urlencoded" }],
    ["a JSON array", { body: JSON.stringify([{ url: PAGE_URL }]) }],
    ["a body-less POST", {}],
  ]) {
    const answer = await post(port, request);
    check(`415 json-required for ${name}, in the envelope`,
      answer.status === 415 && answer.json?.ok === false && answer.json?.error === "Send the request as JSON." &&
        answer.json?.code === "json-required",
      `${answer.status} ${answer.text}`);
  }
  // The HTTP kit's envelope (4.5b): {ok:false, code, error}, the old texts kept.
  for (const [name, body, code] of [
    ["no url", {}, "invalid_url"],
    ["a numeric url", { url: 42 }, "invalid_url"],
    ["a help page", { url: "https://www.notion.so/help/guides" }, "not_notion_page"],
    ["a published notion.site page", { url: `https://acme.notion.site/Plan-${PAGE_ID}` }, "not_notion_page"],
    ["a lookalike host", { url: `https://www.notion.so.example.test/acme/Plan-${PAGE_ID}` }, "not_notion_page"],
    ["http", { url: `http://www.notion.so/acme/Plan-${PAGE_ID}` }, "not_notion_page"],
    ["a notion:// link", { url: DEEP_LINK }, "not_notion_page"],
  ]) {
    const answer = await postJson(port, body);
    const error = code === "invalid_url" ? "url must be a string." : "url isn't a Notion page link.";
    check(`400 ${code} for ${name}, in the envelope`,
      answer.status === 400 && JSON.stringify(answer.json) === JSON.stringify({ ok: false, code, error }),
      `${answer.status} ${answer.text}`);
  }
  check("nothing recorded for any refused request", logLines(openLog).length === 0, readLog(openLog));

  {
    const answer = await postJson(port, { url: PAGE_URL, deepLink: "notion://evil", app: "Calculator" });
    const lines = logLines(openLog);
    check("a page link: ok:true recorded, the exact argv (unknown keys ignored)",
      answer.status === 200 && answer.json?.ok === true && answer.json?.recorded === true &&
        lines.length === 1 && JSON.stringify(lines.at(-1)) === JSON.stringify([DEEP_LINK]),
      `${answer.text} ${readLog(openLog)}`);
    check("the answer never echoes the deep link", !answer.text.includes("notion"), answer.text);
  }
  for (const [name, url, deepLink] of [
    ["app.notion.com", `https://app.notion.com/p/Plan-${PAGE_ID}`,
      `notion://app.notion.com/p/Plan-${PAGE_ID}?deepLinkOpenNewTab=true`],
    ["a database view with its query and hash",
      `https://www.notion.so/acme/${PAGE_ID}?v=${VIEW_ID}#${VIEW_ID}`,
      `notion://app.notion.com/p/acme/${PAGE_ID}?v=${VIEW_ID}&deepLinkOpenNewTab=true#${VIEW_ID}`],
  ]) {
    const answer = await postJson(port, { url });
    check(`${name}: recorded ${deepLink}`,
      answer.json?.ok === true && JSON.stringify(logLines(openLog).at(-1)) === JSON.stringify([deepLink]),
      `${answer.text} ${JSON.stringify(logLines(openLog).at(-1))}`);
  }

  // Boot 2: no log seam, so the manifest guard keeps the plugin off on this
  // isolated instance and /api/notion/open is the host's stub. A recording
  // `open` shim leads PATH: should the guard ever regress, an `open` the
  // server resolves through PATH records here instead of launching Notion.app.
  const shimDir = path.join(fixtureRoot, "bin");
  const shimLog = path.join(fixtureRoot, "open-shim.log");
  const shimPath = `${shimDir}${path.delimiter}${process.env.PATH || ""}`;
  fs.mkdirSync(shimDir);
  fs.writeFileSync(
    path.join(shimDir, "open"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${shimLog}'\n`,
    { mode: 0o755 },
  );
  // Self-tests, neither of which can reach the real `open`: the shim records
  // when run by its absolute path, and PATH resolves `open` to it.
  execFileSync(path.join(shimDir, "open"), ["shim-self-test"]);
  const shimRecords = readLog(shimLog) === "shim-self-test\n";
  const resolved = execFileSync("/bin/sh", ["-c", "command -v open"], {
    env: { ...process.env, PATH: shimPath },
    encoding: "utf8",
  }).trim();
  const shimLeadsPath = resolved === path.join(shimDir, "open");
  check("self-test: the open shim records and leads PATH", shimRecords && shimLeadsPath,
    `${JSON.stringify(readLog(shimLog))} ${resolved}`);
  if (shimRecords && shimLeadsPath) {
    fs.writeFileSync(shimLog, "");
    await harness.restart({ REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG: "", PATH: shimPath });
    const before = logLines(openLog).length;
    const answer = await postJson(port, { url: PAGE_URL });
    const row = await pluginRow();
    check("no log seam: the guard keeps the plugin off on an isolated instance",
      row?.state === "off" && /^guard: /.test(row.reason || "") && row.registered === false, JSON.stringify(row));
    check("no log seam: the route answers the host's 503 stub (plugin_disabled), which the page falls back on",
      answer.status === 503 && answer.json?.ok === false && answer.json?.error?.code === "plugin_disabled" &&
        answer.json.error.plugin === "notion",
      `${answer.status} ${answer.text}`);
    check("no log seam: `open` never ran and nothing was recorded",
      !readLog(shimLog).includes("notion:") && logLines(openLog).length === before,
      `${JSON.stringify(readLog(shimLog))} ${readLog(openLog)}`);
  }
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  await harness?.shutdown();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
finish("probe-notion-desktop-link");
