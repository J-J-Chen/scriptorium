// @ts-check
// slack-app-open.js — import-free leaf behind every "Open in Slack" in the FE.
//
// The local server builds and validates the slack:// deep link and hands it to
// the desktop app (POST /api/slack/open; slack-desktop-link.js), so the browser
// never navigates to slack:// and Chrome's "Open Slack.app?" prompt never shows.
// The https permalink is the fallback, opened only when that answer is anything
// but a 2xx `{ ok: true }` (an older server's 404, ok:false, a network error,
// unreadable JSON). Anchors keep their https href, target and rel, so a
// modified click, a middle click and Copy link still get the permalink.

const TARGET_KEYS = ["conversationId", "ts", "threadTs", "fileId"];

// The server's own shapes (slack-common.js isSlackConversationId; a dotted
// 10.6 ts), so a parsed link is never one the route would answer 400.
const SLACK_ARCHIVE_PATH = /^\/archives\/([A-Z][A-Z0-9]{1,63})(?:\/p(\d{16}))?\/?$/;
const SLACK_TS = /^\d{10}\.\d{6}$/;

// Only a Slack web host may receive the fallback window.open: https, no
// userinfo or port, slack.com / *.slack.com / *.slack-gov.com.
function safeSlackWebUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const slackHost =
      host === "slack.com" ||
      host.endsWith(".slack.com") ||
      host === "slack-gov.com" ||
      host.endsWith(".slack-gov.com");
    return slackHost ? url.href : null;
  } catch {
    return null;
  }
}

function slackOpenBody(target) {
  const body = {};
  if (!target || typeof target !== "object") return body;
  for (const key of TARGET_KEYS) {
    if (typeof target[key] === "string" && target[key]) body[key] = target[key];
  }
  return body;
}

// target: { conversationId, ts?, threadTs? } | { fileId } | {} (the workspace).
// Resolves true when the desktop app took it, false after the web fallback (or
// when there was no safe one). Never rejects, so callers may ignore it.
export async function openInSlackApp(target, webUrl) {
  let opened = false;
  try {
    // `fetch` is looked up at call time: probes stub window.fetch after this
    // module has evaluated.
    const response = await fetch("/api/slack/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(slackOpenBody(target)),
    });
    if (response.ok) {
      const payload = await response.json();
      opened = payload?.ok === true;
    }
  } catch {
    opened = false;
  }
  if (opened) return true;
  const fallback = safeSlackWebUrl(webUrl);
  if (fallback) {
    try {
      window.open(fallback, "_blank", "noopener,noreferrer");
    } catch {
      // A blocked popup leaves nothing else to do.
    }
  }
  return false;
}

// A link's click handler: an unmodified primary click (a keyboard Enter on a
// focused link is one too) goes app-first; any other click, or a link whose
// href is not a Slack web URL, keeps the browser's default (a new tab of the
// href). Never stops propagation, so a row's own handlers still run.
export function slackAppLinkClick(event, target, webUrl) {
  if (
    !event ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !target ||
    !safeSlackWebUrl(webUrl)
  ) {
    return false;
  }
  event.preventDefault();
  void openInSlackApp(target, webUrl);
  return true;
}

// A permalink in message text that names a conversation of THIS workspace:
// https://<workspace>/archives/<C>[/p<16 digits>][?thread_ts=<ts>&cid=<C>] ->
// { conversationId, ts?, threadTs? }. Any other link (another workspace, a
// lookalike host, a file, a malformed id or ts) is null and stays a plain link.
export function slackPermalinkTarget(url, workspaceOrigin) {
  if (typeof url !== "string" || typeof workspaceOrigin !== "string") return null;
  let parsed;
  let origin;
  try {
    parsed = new URL(url);
    origin = new URL(workspaceOrigin);
  } catch {
    return null;
  }
  const host = origin.hostname.toLowerCase();
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.port ||
    (host !== "slack.com" && !host.endsWith(".slack.com")) ||
    parsed.username ||
    parsed.password ||
    parsed.origin !== origin.origin
  ) {
    return null;
  }
  const path = SLACK_ARCHIVE_PATH.exec(parsed.pathname);
  if (!path) return null;
  const conversationId = path[1];
  const target = { conversationId };
  if (path[2]) target.ts = `${path[2].slice(0, 10)}.${path[2].slice(10)}`;
  const params = parsed.searchParams;
  const cid = params.get("cid");
  if (cid !== null && cid !== conversationId) return null;
  const threadTs = params.get("thread_ts");
  if (threadTs !== null) {
    if (!SLACK_TS.test(threadTs)) return null;
    target.threadTs = threadTs;
  }
  return target;
}
