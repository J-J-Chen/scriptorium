// @ts-check
// notion-links.js — which links are Notion pages, and the notion:// deep link
// that opens one in the Notion desktop app. Import-free (shared/ rule): the
// notion plugin's server (plugins/notion/server/notion-desktop-link.js, POST
// /api/notion/open) builds the link it hands `open` from it, and its client
// (plugins/notion/client/) asks it which clicked links go app-first, so both
// sides agree on every URL.
//
// A page link is https on a Notion app host (notion.so / notion.com with or
// without www., or app.notion.com; never a published notion.site page or a
// mail./calendar. subdomain), with no userinfo, port or empty path segment,
// whose last path segment ends in the page's 32-hex id:
//   https://app.notion.com/p/Launch-plan-<id>          the current domain
//   https://www.notion.so/acme/Launch-plan-<id>        a classic link
// Help, pricing and template pages carry no id, so they stay browser links.
//
// The deep link follows the app's own handling, read from Notion 7.37's
// bundle: its open-url handler keeps only the path, query and hash and puts
// them on the domain it runs on (app.notion.com). An app.notion.com path is
// kept as is, so the app loads the very URL the browser would. A classic
// /<page> or /<workspace>/<page> moves under /p/ (app.notion.com answers 404
// without it): the app does that rewrite for an https www.notion.so link but
// never for a notion:// one, so it happens here. deepLinkOpenNewTab=true makes a running app surface a tab already
// showing the page or open a new one, where a bare link would replace the
// focused tab; the app strips it.

const NOTION_APP_HOSTS = new Set([
  "notion.so",
  "www.notion.so",
  "notion.com",
  "www.notion.com",
  "app.notion.com",
]);
// First path segments that are Notion routes, never a workspace (all in the
// app's getDisallowedSpaceUrlsSet): every /<name>/:param route in Notion 7.37's
// route table (an agent run, a chat, a teamspace, …) plus the reserved
// prefixes that sit ahead of an id. A classic /<one of these>/<id> link stays a
// browser link: moved under /p/ it would open as a page that does not exist.
const RESERVED_FIRST_SEGMENTS = new Set([
  "__admin",
  "__export",
  "agent",
  "ai-gtm",
  "chat",
  "ds",
  "front",
  "gallery",
  "image",
  "images",
  "invite",
  "invoice",
  "library",
  "marketplace",
  "native",
  "nativetab",
  "pit-crew",
  "signed",
  "signup",
  "space",
  "team",
  "template",
  "templates",
]);
const PAGE_ID_SEGMENT = /(?:^|-)[0-9a-f]{32}$/i;
const NOTION_URL_MAX = 2048;

// The deep link's path segments for a page link's, or null.
function pagePath(host, segments) {
  const page = segments.at(-1);
  if (!page || !PAGE_ID_SEGMENT.test(page)) return null;
  if (host === "app.notion.com" || segments[0] === "p") return segments;
  if (segments.length === 1) return ["p", page];
  if (segments.length === 2 && !RESERVED_FIRST_SEGMENTS.has(segments[0])) return ["p", ...segments];
  return null;
}

// The notion:// deep link for a Notion page's https URL; null for any other
// value (another host, a page-less Notion URL, a non-string).
export function notionDesktopUrl(value) {
  if (typeof value !== "string" || !value || value.length > NOTION_URL_MAX) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!NOTION_APP_HOSTS.has(url.hostname)) return null;
  if (url.pathname.includes("//")) return null;
  const segments = pagePath(url.hostname, url.pathname.split("/").filter(Boolean));
  if (!segments) return null;
  url.searchParams.set("deepLinkOpenNewTab", "true");
  return `notion://app.notion.com/${segments.join("/")}${url.search}${url.hash}`;
}
