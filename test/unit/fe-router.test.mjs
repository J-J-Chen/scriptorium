// The hash router (phase 4 increment 4.33, public/js/core/router.js): parsing
// "#view=<name>", opening a plugin-host page, an alias, a core view and
// "workspace", an unknown name opening nothing, and initRouter waiting for
// plugins:ready before it routes and consumes the hash. Fake host and window;
// smoke G12 follows a real #view= hash in a page. Fictional ids only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLUGINS_READY_EVENT, createPluginHost } from "../../public/js/core/plugin-host.js";
import { addRouteView, initRouter, openRouteView, parseViewHash } from "../../public/js/core/router.js";

function fakeWindow(hash = "") {
  const target = new EventTarget();
  const win = {
    location: { hash, pathname: "/", search: "?acme=1" },
    history: { replaceState: (state, title, url) => { win.replaced.push(url); win.location.hash = ""; } },
    replaced: [],
    events: [],
    addEventListener: (...args) => target.addEventListener(...args),
    dispatchEvent(event) {
      win.events.push(event);
      return target.dispatchEvent(event);
    },
  };
  return win;
}

function hostWithPage(opened) {
  const host = createPluginHost({ log: () => {} });
  host.forOwner("acme-notes").pages.register({ id: "acme-board", order: 900, handleKey: () => true, open: () => opened.push("acme-board") });
  host.forOwner("acme-notes").pages.register({ id: "reviews-page", order: 1500, handleKey: () => true, open: () => opened.push("reviews-page") });
  host.forOwner("acme-notes").pages.register({ id: "acme-closed", order: 901, handleKey: () => true });
  return host;
}

test("parseViewHash: only #view=<name>, decoded and trimmed", () => {
  assert.equal(parseViewHash("#view=acme-board"), "acme-board");
  assert.equal(parseViewHash("#view=acme%20board"), "acme board");
  assert.equal(parseViewHash("#view="), null);
  assert.equal(parseViewHash("#view=%E0%A4%A"), null, "a bad escape");
  assert.equal(parseViewHash("#open=agent:term_acme"), null);
  assert.equal(parseViewHash(""), null);
});

test("openRouteView: a page's open(), the reviews alias, a core view, workspace, and nothing for an unknown name", () => {
  const opened = [];
  const host = hostWithPage(opened);
  const win = fakeWindow();
  assert.equal(openRouteView("acme-board", { host, win }), true);
  assert.equal(openRouteView("reviews", { host, win }), true);
  assert.equal(addRouteView("acme-help", () => opened.push("acme-help")), true);
  assert.equal(addRouteView("acme-help", () => {}), false, "a name is added once");
  assert.equal(openRouteView("acme-help", { host, win }), true);
  assert.equal(openRouteView("workspace", { host, win }), true);
  assert.equal(win.events.at(-1).type, "top-level-view:open");
  assert.deepEqual(win.events.at(-1).detail, { view: "workspace" });
  assert.equal(openRouteView("acme-closed", { host, win }), false, "a page without open()");
  assert.equal(openRouteView("acme-nowhere", { host, win }), false);
  assert.deepEqual(opened, ["acme-board", "reviews-page", "acme-help"]);
});

test("initRouter: a #view= at load waits for plugins:ready, then opens and consumes the hash; an unknown one opens nothing", () => {
  const opened = [];
  const unknown = [];
  const host = hostWithPage(opened);
  const win = fakeWindow("#view=acme-board");
  initRouter({ host, win, onUnknown: (name) => unknown.push(name) });
  assert.deepEqual(opened, [], "not before plugins:ready");
  win.dispatchEvent(new Event("hashchange"));
  assert.deepEqual(opened, [], "a hashchange before ready waits too");
  host.markReady();
  win.dispatchEvent(new Event(PLUGINS_READY_EVENT));
  assert.deepEqual(opened, ["acme-board"]);
  assert.deepEqual(win.replaced, ["/?acme=1"]);
  win.location.hash = "#view=acme-nowhere";
  win.dispatchEvent(new Event("hashchange"));
  assert.deepEqual(unknown, ["acme-nowhere"]);
  assert.equal(win.location.hash, "", "an unknown name is consumed too");
  win.location.hash = "#open=agent:term_acme";
  win.dispatchEvent(new Event("hashchange"));
  assert.equal(win.location.hash, "#open=agent:term_acme", "#open= is transport.js's, never touched");
  assert.deepEqual(opened, ["acme-board"]);
});

test("initRouter: once ready, a hash at init routes at once", () => {
  const opened = [];
  const host = hostWithPage(opened);
  host.markReady();
  initRouter({ host, win: fakeWindow("#view=acme-board") });
  assert.deepEqual(opened, ["acme-board"]);
});
