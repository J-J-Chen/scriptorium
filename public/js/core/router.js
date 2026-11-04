// core/router.js — the hash router (phase 4 increment 4.33): "#view=<name>"
// opens a top-level view, at load and on every hashchange. A name is a page
// registered on the plugin host with an open() (core/plugin-host.js pages:
// "settings", "slack-messages", "slack-search", "linear-plan",
// "linear-inbox", "reviews-page", "requests"; "reviews" is reviews-page's
// top-level-view name), or one the shell adds with addRouteView ("help",
// app.js). "workspace" hands the screen back: the top-level-view:open that
// names it closes every page, as a terminal visit does. The hash is consumed
// (replaceState), so the same link works again; an unknown name opens nothing.
// "#open=" deep links stay notifications/transport.js's, which consumes and
// clears them first (its hashchange listener is registered before this one).
// Like an #open= target, a #view= at load waits for plugins:ready, so a
// plugin's page is registered before it is looked up.
//
// DOM-free at import (Node loads it in a unit test); it reads window only when
// initRouter runs.
import { pluginHost, PLUGINS_READY_EVENT } from "./plugin-host.js";

const ALIASES = Object.freeze({ reviews: "reviews-page" });
const routeViews = new Map(); // name -> open()

// "#view=requests" -> "requests"; null for any other hash.
export function parseViewHash(hash) {
  const match = /^#view=(.+)$/.exec(String(hash || ""));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]).trim() || null;
  } catch {
    return null;
  }
}

// A core view the plugin host has no page for (false when the name is taken).
export function addRouteView(name, open) {
  if (typeof name !== "string" || !name || typeof open !== "function" || routeViews.has(name)) return false;
  routeViews.set(name, open);
  return true;
}

// Open a view by name; false (nothing opened) for an unknown one.
export function openRouteView(name, { host = pluginHost, win = globalThis.window } = {}) {
  if (name === "workspace") {
    win.dispatchEvent(new CustomEvent("top-level-view:open", { detail: { view: "workspace" } }));
    return true;
  }
  const core = routeViews.get(name);
  if (core) {
    core();
    return true;
  }
  const page = host.pages.get(ALIASES[name] ?? name);
  if (!page || typeof page.open !== "function") return false;
  page.open();
  return true;
}

// Route the current hash now and on every hashchange. onUnknown(name) hears a
// name nothing opens.
export function initRouter({ host = pluginHost, win = window, onUnknown = () => {} } = {}) {
  const route = () => {
    const name = parseViewHash(win.location.hash);
    if (!name || !host.pendingOpen.isReady()) return; // plugins:ready routes it
    win.history.replaceState(null, "", win.location.pathname + win.location.search);
    if (!openRouteView(name, { host, win })) onUnknown(name);
  };
  win.addEventListener("hashchange", route);
  if (host.pendingOpen.isReady()) route();
  else win.addEventListener(PLUGINS_READY_EVENT, route, { once: true });
}
