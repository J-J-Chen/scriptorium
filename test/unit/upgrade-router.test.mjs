// The upgrade router (phase 4 increment 4.6, src/server/http/upgrade-router.js):
// the trust wall and the token run before any route, a plugin path is reached
// only after both, a malformed URL or an unknown path is destroyed without a
// throw, and a shutting-down server takes no new socket. Fake sockets and
// WebSocketServers throughout; no server listens.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createUpgradeRouter } from "../../src/server/http/upgrade-router.js";

function fakeSocket() {
  return {
    destroyed: false,
    destroys: 0,
    destroy() {
      this.destroyed = true;
      this.destroys += 1;
    },
  };
}

// A WebSocketServer that records each handleUpgrade and its "connection" args.
function fakeWss(name, calls) {
  const wss = new EventEmitter();
  wss.handleUpgrade = (request, _socket, _head, done) => {
    calls.push(`accept:${name}`);
    done({ name });
  };
  wss.on("connection", (_ws, _request, ...args) => calls.push(`connection:${name}:${JSON.stringify(args)}`));
  return wss;
}

// A router whose every stage logs to `calls`; `opts` overrides any of them.
function harness(opts = {}) {
  const calls = [];
  const wss = {
    workspaces: fakeWss("workspaces", calls),
    stream: fakeWss("stream", calls),
    terminals: fakeWss("terminals", calls),
  };
  const router = createUpgradeRouter({
    trust: (request) => {
      calls.push("trust");
      return opts.trust ? opts.trust(request) : { ok: true };
    },
    token: (request) => {
      calls.push("token");
      return opts.token ? opts.token(request) : null;
    },
    isShuttingDown: () => {
      calls.push("shutdown?");
      return Boolean(opts.shuttingDown);
    },
    reject: (socket, status, { stage }) => {
      calls.push(`reject:${stage}:${status}`);
      socket.destroy();
    },
    routes: [
      { match: (pathname) => (pathname.startsWith("/api/requests/") ? [pathname.split("/")[3]] : null), wss: wss.stream },
      { path: "/api/workspaces/socket", wss: wss.workspaces },
    ],
    pluginUpgrade: (request, socket) => {
      calls.push(`plugin:${request.url}`);
      if (!request.url.startsWith("/api/acme/")) return false;
      if (request.url === "/api/acme/off-socket") socket.destroy(); // a plugin that is not on: its 503, then the socket goes
      return true;
    },
    terminals: { wss: wss.terminals, get: (id) => (id === "t1" ? { id } : null) },
  });
  const upgrade = (url) => {
    const socket = fakeSocket();
    router.handle({ url, headers: {} }, socket, Buffer.alloc(0));
    return socket;
  };
  return { calls, router, upgrade };
}

test("trust and token run before any route, in that order", () => {
  for (const url of ["/api/workspaces/socket", "/api/acme/socket", "/api/terminals/t1/socket", "/api/requests/r1/stream", "/nowhere"]) {
    const h = harness();
    h.upgrade(url);
    assert.deepEqual(h.calls.slice(0, 3), ["trust", "token", "shutdown?"], url);
  }
});

test("a trust refusal answers its status and nothing else runs", () => {
  const h = harness({ trust: () => ({ ok: false, status: 403, kind: "origin" }) });
  const socket = h.upgrade("/api/workspaces/socket");
  assert.deepEqual(h.calls, ["trust", "reject:trust:403"]);
  assert.equal(socket.destroyed, true);
});

test("a token refusal answers its status, after trust, before any route or plugin", () => {
  const h = harness({ token: () => ({ status: 401 }) });
  const socket = h.upgrade("/api/acme/socket");
  assert.deepEqual(h.calls, ["trust", "token", "reject:token:401"]);
  assert.equal(socket.destroyed, true);
});

test("a throw in either check is a 400, never an uncaught throw", () => {
  for (const opts of [{ trust: () => { throw new TypeError("bad Host"); } }, { token: () => { throw new Error("token store"); } }]) {
    const h = harness(opts);
    let socket;
    assert.doesNotThrow(() => {
      socket = h.upgrade("/api/workspaces/socket");
    });
    assert.equal(h.calls.at(-1), "reject:error:400");
    assert.equal(socket.destroyed, true);
    assert.ok(!h.calls.some((c) => c.startsWith("accept:") || c.startsWith("plugin:")));
  }
});

test("a plugin path is reached only after trust and token, and after the core routes", () => {
  const h = harness();
  const socket = h.upgrade("/api/acme/socket");
  assert.deepEqual(h.calls, ["trust", "token", "shutdown?", "plugin:/api/acme/socket"]);
  assert.equal(socket.destroyed, false, "the plugin host took it");
  const refused = harness({ trust: () => ({ ok: false, status: 403 }) });
  refused.upgrade("/api/acme/socket");
  assert.ok(!refused.calls.some((c) => c.startsWith("plugin:")));
});

test("the core routes: an exact path and a match's args reach their WebSocketServer", () => {
  const h = harness();
  h.upgrade("/api/workspaces/socket?x=1");
  assert.deepEqual(h.calls.slice(3), ["accept:workspaces", "connection:workspaces:[]"]);
  const s = harness();
  s.upgrade("/api/requests/r7/stream");
  assert.deepEqual(s.calls.slice(3), ["accept:stream", 'connection:stream:["r7"]']);
});

test("a terminal's socket reaches the terminals server with its session", () => {
  const h = harness();
  h.upgrade("/api/terminals/t1/socket");
  assert.deepEqual(h.calls.slice(3), ["plugin:/api/terminals/t1/socket", "accept:terminals", 'connection:terminals:[{"id":"t1"}]']);
});

test("an unknown plugin path, an unknown path and a dead terminal are destroyed", () => {
  for (const url of ["/api/acme-not-a-plugin/socket", "/nowhere", "/api/terminals/gone/socket", "/api/terminals/t1/socket/extra"]) {
    const h = harness();
    const socket = h.upgrade(url);
    assert.deepEqual(h.calls, ["trust", "token", "shutdown?", `plugin:${url}`], `${url}: the plugin host declined, nothing answered`);
    assert.equal(socket.destroys, 1, url);
  }
  // An off plugin's path: the host's stub closes it and returns true, so the
  // router stops there (no second destroy, no terminals match).
  const off = harness();
  const socket = off.upgrade("/api/acme/off-socket");
  assert.deepEqual(off.calls, ["trust", "token", "shutdown?", "plugin:/api/acme/off-socket"]);
  assert.equal(socket.destroys, 1);
});

test("a malformed URL is destroyed without throwing", () => {
  const h = harness();
  const socket = fakeSocket();
  assert.doesNotThrow(() => h.router.handle({ url: "http://[::1", headers: {} }, socket, Buffer.alloc(0)));
  assert.equal(socket.destroys, 1);
  assert.deepEqual(h.calls, ["trust", "token", "shutdown?"], "destroyed, never answered (no 400)");
});

test("shutting down: checked after trust and token, the socket is destroyed and nothing routes", () => {
  const h = harness({ shuttingDown: true });
  const socket = h.upgrade("/api/workspaces/socket");
  assert.deepEqual(h.calls, ["trust", "token", "shutdown?"]);
  assert.equal(socket.destroyed, true);
});

test("paths(): each literal path, a match route's pattern when it gives one, then the terminal socket's (5.5)", () => {
  const { router } = harness();
  assert.deepEqual(router.paths(), [{ path: "/api/workspaces/socket" }, { path: "/api/terminals/:id/socket" }]);
  const wss = fakeWss("p", []);
  const patterned = createUpgradeRouter({
    trust: () => ({ ok: true }), reject: () => {},
    routes: [{ match: () => null, pattern: "/api/x/:id/socket", wss }, { path: "/api/y/socket", wss }],
  });
  assert.deepEqual(patterned.paths(), [{ path: "/api/x/:id/socket" }, { path: "/api/y/socket" }]);
});

test("listen adds exactly one upgrade listener; a bad route throws at construction", () => {
  const server = new EventEmitter();
  const { router } = harness();
  router.listen(server);
  assert.equal(server.listenerCount("upgrade"), 1);
  assert.throws(() => createUpgradeRouter({ trust: () => ({ ok: true }), reject() {}, routes: [{ path: "/x", wss: {} }] }), TypeError);
  assert.throws(() => createUpgradeRouter({ trust: () => ({ ok: true }), reject() {}, routes: [{ wss: { handleUpgrade() {} } }] }), TypeError);
});
