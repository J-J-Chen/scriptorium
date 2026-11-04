// The FE's server client (phase 4 increment 4.5a, public/js/core/api.js): the
// request it builds (a GET with no method key, a write always JSON, a raw body
// as is), what it resolves and what it throws (ApiError's code and message from
// every body shape the server answers), and the live global fetch. Fake
// responses carry only {ok, status, json} unless a case needs headers, as the
// Slack client's probe fakes do.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ApiError, apiFetch } from "../../public/js/core/api.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function respond(status, body, { headers } = {}) {
  const response = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new SyntaxError("Unexpected end of JSON input");
      return typeof body === "string" ? JSON.parse(body) : body;
    },
  };
  if (headers) response.headers = new Headers(headers);
  return response;
}

function recorder(answer) {
  const calls = [];
  const fetchImpl = async (path, init) => {
    calls.push({ path, init });
    return typeof answer === "function" ? answer(path, init) : answer;
  };
  return { calls, fetchImpl };
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

test("a GET sets no method key; a write sends JSON, {} when it has no body", async () => {
  const { calls, fetchImpl } = recorder(respond(200, { ok: true }));
  assert.deepEqual(await apiFetch("/api/x", { cache: "no-store", fetchImpl }), { ok: true });
  await apiFetch("/api/x/do", { method: "post", fetchImpl });
  await apiFetch("/api/x/do", { method: "POST", json: { a: 1 }, headers: { "x-extra": "1" }, fetchImpl });
  await apiFetch("/api/x/1", { method: "DELETE", fetchImpl });
  assert.deepEqual(calls.map(({ init }) => init), [
    { headers: { accept: "application/json" }, cache: "no-store" },
    { headers: { accept: "application/json", "content-type": "application/json" }, method: "POST", body: "{}" },
    { headers: { accept: "application/json", "x-extra": "1", "content-type": "application/json" }, method: "POST", body: "{\"a\":1}" },
    { headers: { accept: "application/json", "content-type": "application/json" }, method: "DELETE", body: "{}" },
  ]);
  assert.equal(typeof calls[0].path, "string");
});

test("a raw body goes as is with no content-type (FormData keeps fetch's boundary)", async () => {
  const { calls, fetchImpl } = recorder(respond(200, { ok: true }));
  const form = new FormData();
  form.set("file", "x");
  const signal = new AbortController().signal;
  await apiFetch("/api/upload", { method: "POST", body: form, signal, keepalive: true, fetchImpl });
  assert.equal(calls[0].init.body, form);
  assert.deepEqual(calls[0].init.headers, { accept: "application/json" });
  assert.equal(calls[0].init.signal, signal);
  assert.equal(calls[0].init.keepalive, true);
});

test("any 2xx resolves to its body, ok:false included; a 204 to null", async () => {
  const skipped = { ok: false, skipped: true, reason: "Restart only applies to the primary instance." };
  assert.deepEqual(await apiFetch("/api/server/restart", { method: "POST", fetchImpl: async () => respond(200, skipped) }), skipped);
  assert.equal(await apiFetch("/api/terminals/t1", { method: "DELETE", fetchImpl: async () => respond(204) }), null);
});

test("an unreadable 2xx, or anything but an object under expect:object, is invalid_response", async () => {
  const unreadable = await rejection(apiFetch("/api/x", { fetchImpl: async () => respond(200) }));
  assert.ok(unreadable instanceof ApiError);
  assert.deepEqual([unreadable.status, unreadable.code], [200, "invalid_response"]);
  for (const body of [[], null, 3]) {
    const wrong = await rejection(apiFetch("/api/x", { expect: "object", fetchImpl: async () => respond(200, body) }));
    assert.deepEqual([wrong.status, wrong.code], [200, "invalid_response"]);
  }
  const empty = await rejection(apiFetch("/api/x", { expect: "object", fetchImpl: async () => respond(204) }));
  assert.deepEqual([empty.status, empty.code], [204, "invalid_response"]);
});

test("a refusal's code and message come from every body shape the server answers", async () => {
  const cases = [
    [{ ok: false, code: "invalid_request", error: "Invalid JSON request body." }, "invalid_request", "Invalid JSON request body."],
    [{ error: "no such workspace" }, null, "no such workspace"],
    [{ ok: false, reason: "persist-failed" }, null, "persist-failed"],
    [{ ok: false, error: { code: "plugin_disabled", plugin: "acme", reason: "settings: off" } }, "plugin_disabled", "Request failed (503)."],
    [{ ok: false, error: { code: "auth-required", message: "Sign in again." } }, "auth-required", "Sign in again."],
    // 4.5b's legacy objects: the object kept, its code and a message top-level.
    [{ ok: false, error: { code: "plugin_disabled", plugin: "acme", reason: "settings: off" }, code: "plugin_disabled",
      message: "Acme is off on this server (plugin_disabled)." }, "plugin_disabled", "Acme is off on this server (plugin_disabled)."],
    [{ ok: false, error: { code: "auth-required", message: "Sign in again." }, code: "auth-required", message: "Sign in again." },
      "auth-required", "Sign in again."],
    [{ ok: false, code: "busy", message: "Busy now." }, "busy", "Busy now."],
    [[1, 2], null, "Request failed (503)."],
  ];
  for (const [body, code, message] of cases) {
    const error = await rejection(apiFetch("/api/x", { fetchImpl: async () => respond(503, body) }));
    assert.ok(error instanceof ApiError);
    assert.deepEqual([error.status, error.code, error.message, error.body], [503, code, message, body], JSON.stringify(body));
  }
});

test("a non-JSON refusal has a null code and body; retryAfterMs is the body's, else Retry-After", async () => {
  const html = await rejection(apiFetch("/api/x", { fetchImpl: async () => respond(404) }));
  assert.deepEqual([html.status, html.code, html.body, html.message, html.retryAfterMs], [404, null, null, "Request failed (404).", null]);
  const fromBody = await rejection(apiFetch("/api/x", { fetchImpl: async () => respond(429, { code: "rate_limited", error: "Slow down.", retryAfterMs: 12000 }) }));
  assert.equal(fromBody.retryAfterMs, 12000);
  const fromHeader = await rejection(apiFetch("/api/x", {
    fetchImpl: async () => respond(503, { ok: false, code: "busy", error: "Busy." }, { headers: { "Retry-After": "3" } }),
  }));
  assert.equal(fromHeader.retryAfterMs, 3000);
});

test("a transport failure keeps its message (status 0, network), or reads aborted once the signal aborted", async () => {
  const failed = await rejection(apiFetch("/api/x", { fetchImpl: async () => {
    throw new TypeError("fetch failed");
  } }));
  assert.deepEqual([failed.status, failed.code, failed.message], [0, "network", "fetch failed"]);
  assert.ok(failed.cause instanceof TypeError);
  const controller = new AbortController();
  controller.abort();
  const aborted = await rejection(apiFetch("/api/x", { signal: controller.signal, fetchImpl: async () => {
    throw new DOMException("This operation was aborted", "AbortError");
  } }));
  assert.deepEqual([aborted.status, aborted.code], [0, "aborted"]);
  // A body read the signal cut short is aborted too, never invalid_response.
  const reading = new AbortController();
  const cut = await rejection(apiFetch("/api/x", { signal: reading.signal, fetchImpl: async () => ({
    ok: true,
    status: 200,
    json: async () => {
      reading.abort();
      throw new DOMException("This operation was aborted", "AbortError");
    },
  }) }));
  assert.deepEqual([cut.status, cut.code], [0, "aborted"]);
});

test("without fetchImpl the global fetch is looked up at each call (a probe stubs it after load)", async () => {
  const seen = [];
  globalThis.fetch = async (path) => {
    seen.push(`first ${path}`);
    return respond(200, { n: 1 });
  };
  assert.deepEqual(await apiFetch("/api/a"), { n: 1 });
  globalThis.fetch = async (path) => {
    seen.push(`second ${path}`);
    return respond(200, { n: 2 });
  };
  assert.deepEqual(await apiFetch("/api/b"), { n: 2 });
  assert.deepEqual(seen, ["first /api/a", "second /api/b"]);
});
