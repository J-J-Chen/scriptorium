// @ts-check
// Open a Notion page in the Notion DESKTOP app, not a browser tab.
//
// `POST /api/notion/open` (server/index.js, a thin adapter) turns a Notion
// page's https URL into its notion:// deep link (shared/notion-links.js, the
// rules the browser uses too) and hands it to LaunchServices through the
// platform adapter's openApp (`open`), so a Notion link clicked in a Slack
// message goes straight to the app instead of a new tab and Chrome's "Open
// Notion.app?" prompt. The browser (client/notion-app-open.js) falls back to
// the https URL only when this answers anything but `{ ok: true }`.
//
// `open <notion url>` exits 0 once LaunchServices has handed it off (Notion
// comes forward on its own) and 1 (kLSApplicationNotFoundErr, -10814) when no
// app claims `notion:`. A cold start can hold it for seconds.
//
// Import-light on purpose (the shared model + node built-ins; the opener is
// injected), so its probe (probes/probe-notion-links.mjs) runs without a
// server. The opener keeps slack-desktop-link.js's contract.
import fsSync from "node:fs";
import { notionDesktopUrl } from "../../../shared/notion-links.js";

// What notionDesktopUrl can emit, re-checked before `open` (defense in depth).
const DEEP_LINK_RE = /^notion:\/\/app\.notion\.com\/[\x21-\x7e]*$/;

// body = { url }: a Notion page's https URL; other keys are ignored. Returns
// { url } (the deep link) or { code, error } (the route's 400 envelope, 4.5b:
// invalid_request, invalid_url or not_notion_page).
export function buildNotionDesktopUrl(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { code: "invalid_request", error: "Send a JSON object." };
  }
  if (typeof body.url !== "string") return { code: "invalid_url", error: "url must be a string." };
  const url = notionDesktopUrl(body.url);
  return url ? { url } : { code: "not_notion_page", error: "url isn't a Notion page link." };
}

// Hands `url` to LaunchServices: `openApp(url, { timeoutMs })` is the
// platform adapter's openApp with the Notion app named (server/index.js). Never
// throws; resolves { ok, code?, error?, recorded?, pending? }. A refusal is a
// soft 200 { ok:false, code, error } (the code since 4.5b):
//   not a deep link -> not_notion_link (never reached through the route,
//                   which builds the link itself)
//   logPath set  -> appends JSON.stringify([url]) + "\n" and runs nothing
//                   ({ ok, recorded }; the probe seam; record_failed when the
//                   append fails)
//   !enabled     -> open_disabled (an isolated instance never launches the app)
//   opened       -> { ok:true }
//   killed       -> { ok:true, pending:true }: `open` outlived its timeout
//                   because Notion is cold-launching and the handoff is already
//                   queued, so a browser fallback would open it twice
//   otherwise    -> app_unavailable (no app claims notion:, no Notion.app, no
//                   `open` binary)
export async function openNotionDesktopUrl(url, { enabled = false, logPath = "", openApp = null, timeoutMs = 8000 } = {}) {
  if (typeof url !== "string" || !DEEP_LINK_RE.test(url)) {
    return { ok: false, code: "not_notion_link", error: "Not a Notion app link." };
  }
  if (logPath) {
    try {
      await fsSync.promises.appendFile(logPath, `${JSON.stringify([url])}\n`);
      return { ok: true, recorded: true };
    } catch {
      return { ok: false, code: "record_failed", error: "Couldn't record the Notion link." };
    }
  }
  if (!enabled || typeof openApp !== "function") {
    return { ok: false, code: "open_disabled", error: "Notion desktop open is off on this instance." };
  }
  let opened = null;
  try {
    opened = await openApp(url, { timeoutMs });
  } catch {
    opened = null;
  }
  if (opened?.ok === true) return { ok: true };
  if (opened?.killed === true) return { ok: true, pending: true };
  return { ok: false, code: "app_unavailable", error: "Notion desktop app isn't available." };
}
