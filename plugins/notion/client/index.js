// @ts-check
// The notion plugin's client: it registers the Notion page opener with the FE
// host's links registry, so a plain primary click on a Notion page linked in a
// Slack message (slack-message-render.js asks pluginHost.links) opens the
// Notion desktop app. While the plugin is off this module never loads and the
// link stays a plain new-tab link.
import { notionDesktopUrl } from "../../../shared/notion-links.js";
import { notionAppLinkClick } from "./notion-app-open.js";

export function activate(host) {
  host.links.register({
    match: (url) => notionDesktopUrl(url) !== null,
    // ctx.event: the click; notionAppLinkClick keeps a modified or non-primary
    // one the browser's (false) and cancels the new tab when it takes it.
    open: (url, ctx) => notionAppLinkClick(ctx?.event, url),
  });
}
