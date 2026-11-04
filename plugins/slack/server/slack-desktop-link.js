// @ts-check
// Open a Slack target in the Slack DESKTOP app, not a browser tab.
//
// `POST /api/slack/open` (server.js, a thin adapter) builds a `slack://` deep
// link from a strictly validated body and hands it to LaunchServices with
// `open`, so an "Open in Slack" click goes straight to the app instead of
// through the https://<workspace>.slack.com redirect page and Chrome's
// "Open Slack.app?" prompt. The browser (client/legacy/slack-app-open.js) falls
// back to the https permalink only when this answers anything but `{ ok: true }`.
//
// Deep-link shapes, as Slack's desktop handler reads them (team is REQUIRED for
// a channel or file link: the app drops one without it):
//   slack://open[?team=T]                                      the workspace
//   slack://channel?team=T&id=C                                a conversation
//   slack://channel?team=T&id=C&message=TS                     a message
//   slack://channel?team=T&id=C&message=TS&thread_ts=ROOT      a thread reply
//                                    (a thread root: message = thread_ts = ROOT)
//   slack://file?team=T&id=F                                   a file
// `open <slack url>` exits 0 once LaunchServices has handed it off (Slack comes
// forward on its own) and 1 (kLSApplicationNotFoundErr, -10814) when no app
// claims `slack:`. A cold start can hold it for seconds.
//
// Import-light on purpose (the slack-common.js validators + node built-ins), so
// its probe (plugins/slack/probes/probe-slack-desktop-link.mjs) runs without a server.
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import { promisify } from "node:util";
import { isSlackConversationId } from "./slack-common.js";

const execFileAsync = promisify(execFile);

const TEAM_ID_RE = /^[TE][A-Z0-9]{2,63}$/;
const FILE_ID_RE = /^F[A-Z0-9]{2,63}$/;
// The dotted 10.6 form Slack's own links carry (never the p-form of a permalink).
const DEEP_LINK_TS_RE = /^\d{10}\.\d{6}$/;
// What the builder can emit, re-checked before `open` (defense in depth).
const DEEP_LINK_RE = /^slack:\/\/(?:open|channel|file)(?:\?[A-Za-z0-9._=&]*)?$/;

const KNOWN_KEYS = ["conversationId", "ts", "threadTs", "fileId"];

function deepLink(kind, params) {
  const query = new URLSearchParams(params).toString();
  return `slack://${kind}${query ? `?${query}` : ""}`;
}

// body = { conversationId?, ts?, threadTs?, fileId? }: each key optional, a
// string when present; unknown keys (a browser-sent team among them) are
// ignored, since the team always comes from the server's verified identity.
// Returns { url } or { error }; `{ error: "no-team" }` means a conversation or
// file target with no known workspace (the route answers ok:false, so the
// browser falls back to the web URL).
export function buildSlackDesktopUrl(body, teamId) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Send a JSON object." };
  }
  const input = {};
  for (const key of KNOWN_KEYS) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return { error: `${key} must be a string.` };
    input[key] = value;
  }
  const team = typeof teamId === "string" && TEAM_ID_RE.test(teamId) ? teamId : null;

  if (input.fileId !== undefined) {
    if (!FILE_ID_RE.test(input.fileId)) return { error: "fileId isn't a Slack file id." };
    if (input.conversationId !== undefined || input.ts !== undefined || input.threadTs !== undefined) {
      return { error: "A file link takes no conversation or message." };
    }
    if (!team) return { error: "no-team" };
    return { url: deepLink("file", [["team", team], ["id", input.fileId]]) };
  }

  if (input.conversationId === undefined) {
    if (input.ts !== undefined || input.threadTs !== undefined) {
      return { error: "A message link needs its conversationId." };
    }
    return { url: deepLink("open", team ? [["team", team]] : []) };
  }

  if (!isSlackConversationId(input.conversationId)) {
    return { error: "conversationId isn't a Slack conversation id." };
  }
  for (const key of ["ts", "threadTs"]) {
    if (input[key] !== undefined && !DEEP_LINK_TS_RE.test(input[key])) {
      return { error: `${key} must be a Slack timestamp like 1700000000.000100.` };
    }
  }
  if (!team) return { error: "no-team" };
  const params = [["team", team], ["id", input.conversationId]];
  // A thread with no message named opens at its root (message = thread_ts).
  const message = input.ts ?? input.threadTs;
  if (message !== undefined) params.push(["message", message]);
  if (input.threadTs !== undefined) params.push(["thread_ts", input.threadTs]);
  return { url: deepLink("channel", params) };
}

// The _LOG probe seam (integrations.slackDesktopOpen.logPath) the route uses:
// honoured off the primary only, "" on it. A recorded link answers ok:true, so
// on the primary a stray line would swallow every click with no https fallback.
export function slackDesktopOpenLog({ isPrimary, logPath }) {
  return isPrimary ? "" : logPath || "";
}

// Hands `url` to LaunchServices: `open <url>` through execFile (no shell, no
// -g, so Slack comes forward). Never throws; resolves { ok, code?, error?,
// recorded?, pending? } (the route's 200 answer; each ok:false carries the
// HTTP kit's code, 4.5b):
//   not a deep link -> { ok:false, code:"invalid_request" }
//   logPath set  -> appends JSON.stringify([url]) + "\n" and runs nothing
//                   ({ ok, recorded }; the probe seam, like runWhatsappOpen),
//                   or { ok:false, code:"record_failed" }
//   !enabled     -> { ok:false, code:"desktop_open_disabled" } (an isolated
//                   instance never launches the app)
//   exit 0       -> { ok:true }
//   timed out    -> { ok:true, pending:true }: Slack is cold-launching and the
//                   handoff is already queued, so a browser fallback would
//                   open it twice
//   other error  -> { ok:false, code:"open_failed" } (no app claims slack:, or
//                   no `open` binary)
export async function openSlackDesktopUrl(
  url,
  { enabled = false, logPath = "", execFileImpl = execFileAsync, timeoutMs = 8000 } = {},
) {
  if (typeof url !== "string" || !DEEP_LINK_RE.test(url)) {
    return { ok: false, code: "invalid_request", error: "Not a Slack app link." };
  }
  if (logPath) {
    try {
      await fsSync.promises.appendFile(logPath, `${JSON.stringify([url])}\n`);
      return { ok: true, recorded: true };
    } catch {
      return { ok: false, code: "record_failed", error: "Couldn't record the Slack link." };
    }
  }
  if (!enabled) return { ok: false, code: "desktop_open_disabled", error: "Slack desktop open is off on this instance." };
  try {
    await execFileImpl("open", [url], { timeout: timeoutMs });
    return { ok: true };
  } catch (error) {
    if (error?.killed || error?.signal) return { ok: true, pending: true };
    return { ok: false, code: "open_failed", error: "Slack desktop app isn't available." };
  }
}
