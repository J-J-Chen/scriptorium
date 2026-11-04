// The HTTP kit (phase 4 increment 4.5a, src/server/http/route.js): the error
// envelope for every thrown shape, route()'s no-store and abort rules,
// syncRoute answering in the tick it runs, jsonOnly's 415, and the command
// cache's replay. Fake requests and responses, except one loopback express
// app for body-parser's own error.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import express from "express";
import {
  HttpError, JSON_GATE, commandRoute, createCommandCache, jsonOnly, route, sendError, syncRoute, toEnvelope,
} from "../../src/server/http/route.js";

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    headers: {},
    statusCode: 200,
    body: undefined,
    writes: 0,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.writes += 1;
      this.body = body;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    end(text) {
      this.writes += 1;
      this.body = text === undefined ? undefined : JSON.parse(text);
      this.headersSent = true;
      this.writableEnded = true;
    },
  });
  return res;
}

function fakeReq({ method = "POST", path = "/api/x", contentType, body } = {}) {
  const req = new EventEmitter();
  Object.assign(req, { method, path, url: path, headers: contentType ? { "content-type": contentType } : {}, body });
  return req;
}

function fakeLogger() {
  const lines = [];
  return { lines, error: (...args) => lines.push(args.join(" ")) };
}

test("an HttpError keeps its status, code, message, details, retry and extras", () => {
  const error = new HttpError(429, "concurrency-limit", "Too many runs.", {
    details: { running: 3 }, retryAfterMs: 1500.2, extras: { limit: 3, ok: true, code: "x", error: "y" },
  });
  assert.equal(error.statusCode, 429);
  assert.deepEqual(toEnvelope(error), {
    status: 429,
    retryAfterMs: 1501,
    body: { ok: false, code: "concurrency-limit", error: "Too many runs.", details: { running: 3 }, retryAfterMs: 1501, limit: 3 },
  });
});

test("a duck-typed status error keeps its code and message but none of its other fields", () => {
  const error = Object.assign(new Error("Set elsewhere."), { status: 409, code: "credential-overridden", path: "/home/x/secrets.json" });
  assert.deepEqual(toEnvelope(error).body, { ok: false, code: "credential-overridden", error: "Set elsewhere." });
  // A system or node code is not an envelope code: the status's own one is.
  const enoent = Object.assign(new Error("No such file."), { status: 404, code: "ENOENT" });
  assert.deepEqual(toEnvelope(enoent).body, { ok: false, code: "not_found", error: "No such file." });
  const nodeCode = Object.assign(new Error("Bad."), { statusCode: 400, code: "ERR_INVALID_ARG_TYPE" });
  assert.equal(toEnvelope(nodeCode).body.code, "invalid_request");
});

test("a body-parser error answers fixed text, never its message (which quotes the body)", () => {
  const parse = Object.assign(new SyntaxError("Unexpected token s in JSON: secret-body"), { status: 400, type: "entity.parse.failed" });
  assert.deepEqual(toEnvelope(parse), { status: 400, retryAfterMs: null, body: { ok: false, code: "invalid_request", error: "Invalid JSON request body." } });
  const big = Object.assign(new Error("request entity too large"), { status: 413, type: "entity.too.large", limit: 1 });
  assert.deepEqual(toEnvelope(big).body, { ok: false, code: "request_too_large", error: "The request body is too large." });
  const charset = Object.assign(new Error("unsupported charset \"X\""), { status: 415, type: "charset.unsupported", charset: "x" });
  assert.equal(toEnvelope(charset).body.code, "unsupported_media_type");
});

test("a 500, a status outside 4xx/5xx or a plain throw is 500 internal, or `unknown` when given", () => {
  const internal = { status: 500, retryAfterMs: null, body: { ok: false, code: "internal", error: "Unexpected server error." } };
  assert.deepEqual(toEnvelope(Object.assign(new Error("db path /x leaked"), { status: 500 })), internal);
  assert.deepEqual(toEnvelope(Object.assign(new Error("moved"), { status: 302 })), internal);
  assert.deepEqual(toEnvelope(Object.assign(new Error("half"), { status: 404.5 })), internal);
  assert.deepEqual(toEnvelope("a string"), internal);
  assert.deepEqual(toEnvelope(null), internal);
  const unknown = { status: 503, code: "search_unavailable", message: "Search is unavailable." };
  assert.deepEqual(toEnvelope(new TypeError("x is undefined"), { unknown }), {
    status: 503, retryAfterMs: null, body: { ok: false, code: "search_unavailable", error: "Search is unavailable." },
  });
});

test("sendError writes no-store and Retry-After, and logs only a 500 that was not an HttpError", () => {
  const logger = fakeLogger();
  const res = fakeRes();
  sendError(fakeReq(), res, new HttpError(503, "busy", "Busy.", { retryAfterMs: 2001 }), { logger });
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["retry-after"], "3");
  assert.deepEqual(res.body, { ok: false, code: "busy", error: "Busy.", retryAfterMs: 2001 });
  assert.deepEqual(logger.lines, []);
  sendError(fakeReq({ path: "/api/y" }), fakeRes(), new Error("boom"), { logger });
  assert.equal(logger.lines.length, 1);
  assert.match(logger.lines[0], /^POST \/api\/y failed: Error: boom/);
  sendError(fakeReq(), fakeRes(), new HttpError(500, "internal", "Deliberate."), { logger });
  sendError(fakeReq(), fakeRes(), new Error("quiet"), { logger, log: false });
  assert.equal(logger.lines.length, 1);
});

test("route() answers a body as 200 and {status, body} as given, no-store, and maps throws", async () => {
  const res = fakeRes();
  await route(() => ({ ok: true, n: 1 }))(fakeReq(), res);
  assert.deepEqual([res.statusCode, res.headers["cache-control"], res.body], [200, "no-store", { ok: true, n: 1 }]);
  const created = fakeRes();
  await route(async () => ({ status: 201, body: { ok: true } }))(fakeReq(), created);
  assert.deepEqual([created.statusCode, created.body], [201, { ok: true }]);
  // A body that merely has a `status` field is still a body.
  const plain = fakeRes();
  await route(() => ({ status: "ready" }))(fakeReq(), plain);
  assert.deepEqual([plain.statusCode, plain.body], [200, { status: "ready" }]);
  const refused = fakeRes();
  await route(() => {
    throw new HttpError(400, "invalid-request", "Name is required.", { extras: { field: "name" } });
  })(fakeReq(), refused);
  assert.deepEqual([refused.statusCode, refused.body], [400, { ok: false, code: "invalid-request", error: "Name is required.", field: "name" }]);
  const logger = fakeLogger();
  const crashed = fakeRes();
  await route(async () => {
    throw new Error("secret detail");
  }, { logger })(fakeReq(), crashed);
  assert.deepEqual([crashed.statusCode, crashed.body], [500, { ok: false, code: "internal", error: "Unexpected server error." }]);
  assert.equal(logger.lines.length, 1);
});

test("route() aborts its signal when the client goes and then writes nothing", async (t) => {
  for (const [label, go] of [
    ["res close", (req, res) => res.emit("close")],
    ["req aborted", (req) => req.emit("aborted")],
  ]) {
    await t.test(label, async () => {
      const req = fakeReq();
      const res = fakeRes();
      let seen = null;
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const done = route(async (_req, { signal }) => {
        seen = signal;
        await gate;
        return { ok: true };
      })(req, res);
      go(req, res);
      assert.equal(seen.aborted, true);
      release();
      await done;
      assert.equal(res.writes, 0);
      assert.equal(res.listenerCount("close"), 0);
      assert.equal(req.listenerCount("aborted"), 0);
    });
  }
  await t.test("a close after the response ended is not an abort", async () => {
    const res = fakeRes();
    let signal = null;
    await route((_req, ctx) => {
      signal = ctx.signal;
      return { ok: true };
    })(fakeReq(), res);
    res.emit("close");
    assert.equal(signal.aborted, false);
    assert.equal(res.writes, 1);
  });
  await t.test("a destroyed response is not written, nor is a thrown one", async () => {
    const res = fakeRes();
    await route(() => {
      res.destroyed = true;
      throw new Error("late");
    }, { logger: fakeLogger() })(fakeReq(), res);
    assert.equal(res.writes, 0);
  });
});

test("syncRoute() writes before it returns, and a promise from its handler is a 500", () => {
  const res = fakeRes();
  const returned = syncRoute(() => ({ ok: true }))(fakeReq(), res);
  assert.equal(returned, undefined);
  assert.deepEqual([res.writes, res.statusCode, res.headers["cache-control"], res.body], [1, 200, "no-store", { ok: true }]);
  const refused = fakeRes();
  syncRoute(() => {
    throw new HttpError(404, "unknown-terminal", "No such terminal.");
  })(fakeReq(), refused);
  assert.deepEqual([refused.statusCode, refused.body], [404, { ok: false, code: "unknown-terminal", error: "No such terminal." }]);
  const logger = fakeLogger();
  const promised = fakeRes();
  syncRoute(async () => ({ ok: true }), { logger })(fakeReq(), promised);
  assert.deepEqual([promised.statusCode, promised.body.code], [500, "internal"]);
  assert.match(logger.lines[0], /returned a promise/);
});

test("jsonOnly() answers 415 json-required unless the body is JSON, and carries JSON_GATE", () => {
  const gate = jsonOnly();
  assert.equal(gate.name, "jsonOnly");
  assert.equal(gate[JSON_GATE], true);
  assert.equal(JSON_GATE, Symbol.for("scriptorium.http.jsonGate"));
  let passed = 0;
  gate(fakeReq({ contentType: "application/json; charset=utf-8" }), fakeRes(), () => passed++);
  assert.equal(passed, 1);
  for (const contentType of [undefined, "text/plain", "application/x-www-form-urlencoded"]) {
    const res = fakeRes();
    gate(fakeReq({ contentType }), res, () => passed++);
    assert.deepEqual([res.statusCode, res.headers["cache-control"], res.body], [415, "no-store", { ok: false, error: "Send the request as JSON.", code: "json-required" }]);
  }
  assert.equal(passed, 1);
  const custom = fakeRes();
  jsonOnly({ code: "unsupported_media_type", message: "JSON only." })(fakeReq(), custom, () => {});
  assert.deepEqual(custom.body, { ok: false, error: "JSON only.", code: "unsupported_media_type" });
});

test("the command cache expires by TTL and prunes expired entries first, then the oldest", () => {
  let now = 0;
  const cache = createCommandCache({ ttlMs: 100, max: 3, now: () => now });
  cache.remember("a", { n: 1 });
  cache.remember("", { n: 0 });
  assert.equal(cache.size, 1);
  assert.deepEqual(cache.recall("a"), { n: 1 });
  assert.equal(cache.recall(null), null);
  now = 101;
  assert.equal(cache.recall("a"), null);
  assert.equal(cache.size, 0);
  now = 0;
  cache.remember("old", 1);
  now = 50;
  cache.remember("b", 2);
  cache.remember("c", 3);
  now = 120;
  cache.remember("d", 4); // over max: "old" (expired) goes, nothing else
  assert.deepEqual(["old", "b", "c", "d"].map((id) => cache.recall(id)), [null, 2, 3, 4]);
  cache.remember("e", 5); // over max, none expired: the oldest ("b") goes
  assert.deepEqual(["b", "c", "d", "e"].map((id) => cache.recall(id)), [null, 3, 4, 5]);
});

test("commandRoute() replays a 2xx for a repeated commandId and re-applies anything else", () => {
  const cache = createCommandCache();
  let calls = 0;
  let next = () => ({ ok: true, n: calls });
  const handler = commandRoute(() => {
    calls += 1;
    return next();
  }, { cache });
  const send = (body) => {
    const res = fakeRes();
    handler(fakeReq({ body }), res);
    return res;
  };
  assert.deepEqual(send({ commandId: "c1" }).body, { ok: true, n: 1 });
  assert.deepEqual(send({ commandId: "c1" }).body, { ok: true, n: 1 });
  assert.equal(calls, 1);
  next = () => ({ status: 503, body: { ok: false, reason: "persist-failed" } });
  assert.equal(send({ commandId: "c2" }).statusCode, 503);
  next = () => {
    throw new HttpError(400, "bad", "Bad.");
  };
  assert.equal(send({ commandId: "c2" }).statusCode, 400);
  next = () => ({ ok: true, n: calls });
  assert.deepEqual(send({ commandId: "c2" }).body, { ok: true, n: 4 });
  assert.deepEqual(send({}).body, { ok: true, n: 5 });
  assert.deepEqual(send({}).body, { ok: true, n: 6 });
  assert.equal(calls, 6);
});

test("behind express.json(), malformed JSON reaches sendError as the fixed 400 envelope", async () => {
  const app = express();
  app.use(express.json());
  app.post("/api/x", route(() => ({ ok: true })));
  app.use((error, req, res, _next) => sendError(req, res, error, { logger: fakeLogger() }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/x`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{\"secret-body\":",
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.doesNotMatch(text, /secret-body/);
    assert.deepEqual(JSON.parse(text), { ok: false, code: "invalid_request", error: "Invalid JSON request body." });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
