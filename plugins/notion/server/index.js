// @ts-check
// The notion plugin's server half: POST /api/notion/open. notion-desktop-link.js
// turns a Notion page's https URL into its notion:// deep link and hands it to
// the platform adapter's openApp, so a click skips the new tab and Chrome's
// "Open Notion.app?" prompt. Body: { url } (a Notion page link,
// shared/notion-links.js). Any answer but { ok:true } makes the browser open the
// https URL instead, as does the host's 503 stub while the plugin is off.
// JSON-only (ctx.router.postJson): a JSON POST always preflights, so another
// site can't fire it. A refusal is the HTTP kit's envelope {ok:false, code,
// error} (4.5b): 415 json-required, 400 invalid_url | not_notion_page, and
// the opener's soft 200s (notion-desktop-link.js).
import { buildNotionDesktopUrl, openNotionDesktopUrl } from "./notion-desktop-link.js";

// Only the primary launches the app. The _LOG seam answers ok:true, so it is
// honoured OFF the primary only: on the primary a stray line would swallow every
// click with no https fallback (the guard lets an isolated instance on only
// with the seam set).
export function openOptions({ isPrimary, logPath }) {
  return isPrimary ? { enabled: true, logPath: "" } : { enabled: false, logPath: logPath || "" };
}

export function register(ctx) {
  const options = openOptions({
    isPrimary: ctx.isPrimary,
    logPath: ctx.config.value("integrations.notionDesktopOpen.log"),
  });
  const openApp = (url, { timeoutMs }) => ctx.platform.openApp(url, { app: "Notion", timeoutMs });
  ctx.router.postJson("/api/notion/open", async (req, res) => {
    const body = req.body;
    // postJson checked the Content-Type, and express.json's strict parse turned
    // a JSON scalar into its 400 already; a JSON array is still no object.
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(415).json({ ok: false, error: "Send the request as JSON.", code: "json-required" });
      return;
    }
    const built = buildNotionDesktopUrl(body);
    if (built.error) {
      res.status(400).json({ ok: false, code: built.code, error: built.error });
      return;
    }
    res.json(await openNotionDesktopUrl(built.url, { ...options, openApp }));
  });
}
