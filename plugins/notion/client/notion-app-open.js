// @ts-check
// notion-app-open.js — the notion plugin's opener: a Notion link opens the
// Notion app (client/index.js registers it with the FE host's links registry).
//
// The local server builds the notion:// deep link and hands it to the desktop
// app (POST /api/notion/open; server/notion-desktop-link.js), so the browser
// never navigates to notion:// and Chrome's "Open Notion.app?" prompt never
// shows. Which links qualify is shared/notion-links.js, the rules the server
// checks too: a Notion PAGE on a notion.so / notion.com host. The https URL is
// the fallback, opened only when that answer is anything but a 2xx
// `{ ok: true }` (an older server's 404, the 503 of a plugin turned off since
// this page loaded, ok:false, a network error, unreadable JSON). Anchors keep
// their https href, target and rel, so a modified click, a middle click and
// Copy link still get the web page.
import { notionDesktopUrl } from "../../../shared/notion-links.js";

// Resolves true when the desktop app took `url`, false after the web fallback
// (or when `url` is not a Notion page, which opens nothing). Never rejects, so
// callers may ignore it.
async function openInNotionApp(url) {
  if (!notionDesktopUrl(url)) return false;
  let opened = false;
  try {
    // `fetch` is looked up at call time: probes stub window.fetch after this
    // module has evaluated.
    const response = await fetch("/api/notion/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (response.ok) {
      const payload = await response.json();
      opened = payload?.ok === true;
    }
  } catch {
    opened = false;
  }
  if (opened) return true;
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
    // A blocked popup leaves nothing else to do.
  }
  return false;
}

// A link's click handler: an unmodified primary click (a keyboard Enter on a
// focused link is one too) on a Notion page link goes app-first; any other
// click, or any other link, keeps the browser's default (a new tab of the
// href). Never stops propagation, so a row's own handlers still run.
export function notionAppLinkClick(event, url) {
  if (
    !event ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !notionDesktopUrl(url)
  ) {
    return false;
  }
  event.preventDefault();
  void openInNotionApp(url);
  return true;
}
