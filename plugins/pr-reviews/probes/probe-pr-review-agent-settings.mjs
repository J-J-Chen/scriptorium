// Effective Codex settings over fake stdio RPC only: no real CLI, login, or turn.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createPrReviewAgentSettings } from "../server/pr-review-agent-settings.js";

// The owner's configured terminal effort (config.js CODEX_DEFAULTS.effort,
// phase 0 increment 0.7c); a stranger's default is null.
const TERMINAL_EFFORT = "ultra";

let checks = 0;
async function check(name, run) {
  await run();
  checks += 1;
  console.log(`PASS ${name}`);
}

function fixture(handler = () => ({ config: { model: "configured-model", model_reasoning_effort: "ultra" } })) {
  const calls = [];
  const spawnImpl = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    const record = { binary, args, options, messages: [], kills: [], child };
    calls.push(record);
    let buffer = "";
    const reply = (message) => {
      const encoded = `${JSON.stringify(message)}\n`;
      // Pipes need not preserve JSON line boundaries.
      child.stdout.write(encoded.slice(0, 7));
      child.stdout.write(encoded.slice(7));
    };
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        record.messages.push(message);
        queueMicrotask(async () => {
          if (record.kills.length || message.method === "initialized") return;
          if (message.method === "initialize") return reply({ id: message.id, result: { userAgent: "fixture" } });
          const result = await handler(message, record, calls.length);
          if (result === undefined) return;
          if (result.raw !== undefined) return child.stdout.write(result.raw);
          if (result.error) return reply({ id: message.id, error: result.error });
          reply({ id: message.id, result });
        });
      }
      done();
    } });
    child.kill = (signal) => { record.kills.push(signal); queueMicrotask(() => child.emit("exit", 0, signal)); return true; };
    return child;
  };
  return { calls, spawnImpl };
}

await check("CLI resolves inherited model and effort from the user's config with no override and no thread/turn", async () => {
  const f = fixture(() => ({ config: {
    model: "project-model", model_reasoning_effort: "ultra",
    api_key: "SECRET_CONFIG", model_providers: { fixture: { token: "SECRET_NESTED" } },
  }, origins: { model: { private: "SECRET_ORIGIN" } } }));
  const reader = createPrReviewAgentSettings({ codexPath: "/fixture/codex", env: { PRIVATE_TOKEN: "SECRET_ENV" }, spawnImpl: f.spawnImpl });
  const value = await reader.resolve({}, { cwd: "/fixture/project" });
  assert.deepEqual(value, { provider: "codex", model: "project-model", effort: "ultra", modelSource: "config", effortSource: "config" });
  const [call] = f.calls;
  assert.equal(call.binary, "/fixture/codex");
  assert.deepEqual(call.args, ["app-server"]);
  assert.equal(call.options.cwd, "/fixture/project");
  assert.deepEqual(call.options.stdio, ["pipe", "pipe", "ignore"]);
  assert.deepEqual(call.messages.map((message) => message.method), ["initialize", "initialized", "config/read"]);
  assert.deepEqual(call.messages.at(-1).params, { cwd: "/fixture/project", includeLayers: false });
  assert.deepEqual(call.kills, ["SIGKILL"]);
  assert.ok(!JSON.stringify(value).includes("SECRET"));
});

await check("a configured terminal effort is the same override the terminal wrapper renders", async () => {
  const f = fixture(() => ({ config: { model: "project-model", model_reasoning_effort: TERMINAL_EFFORT } }));
  const reader = createPrReviewAgentSettings({ spawnImpl: f.spawnImpl, terminalEffort: TERMINAL_EFFORT });
  const value = await reader.resolve({}, { cwd: "/fixture/project" });
  assert.deepEqual(value, { provider: "codex", model: "project-model", effort: "ultra", modelSource: "config", effortSource: "terminal" });
  assert.deepEqual(f.calls[0].args, ["-c", 'model_reasoning_effort="ultra"', "app-server"]);
  // A config that still differs (a project layer the -c cannot reach) is "config".
  const other = fixture(() => ({ config: { model: "project-model", model_reasoning_effort: "low" } }));
  const low = await createPrReviewAgentSettings({ spawnImpl: other.spawnImpl, terminalEffort: TERMINAL_EFFORT }).resolve({});
  assert.equal(low.effortSource, "config");
});

await check("explicit review overrides follow terminal defaults in CLI precedence", async () => {
  const f = fixture(() => ({ config: { model: "review-model", model_reasoning_effort: "high" } }));
  const value = await createPrReviewAgentSettings({ spawnImpl: f.spawnImpl, terminalEffort: TERMINAL_EFFORT }).resolve({ provider: "codex", model: "review-model", effort: "high" });
  assert.deepEqual(value, { provider: "codex", model: "review-model", effort: "high", modelSource: "preset", effortSource: "preset" });
  assert.deepEqual(f.calls[0].args, ["-c", 'model_reasoning_effort="ultra"', "-c", 'model="review-model"', "-c", 'model_reasoning_effort="high"', "app-server"]);
});

await check("absent configured model falls back to paginated catalog default without replacing known effort", async () => {
  const f = fixture((message) => {
    if (message.method === "config/read") return { config: { model: null, model_reasoning_effort: "ultra" } };
    if (!message.params.cursor) return { data: [{ model: "other-model", isDefault: false }], nextCursor: "next-page" };
    return { data: [{ model: "catalog-model", isDefault: true, defaultReasoningEffort: "medium" }], nextCursor: null };
  });
  const value = await createPrReviewAgentSettings({ spawnImpl: f.spawnImpl }).resolve({});
  assert.equal(value.model, "catalog-model");
  assert.equal(value.modelSource, "catalog");
  assert.equal(value.effort, "ultra");
  assert.deepEqual(f.calls[0].messages.filter((message) => message.method === "model/list").map((message) => message.params), [
    { includeHidden: true, limit: 100 }, { includeHidden: true, limit: 100, cursor: "next-page" },
  ]);
});

await check("cache and in-flight coalescing are scoped by checkout and explicit settings; fresh and TTL reread", async () => {
  let time = 100, model = "initial-model";
  const f = fixture((message) => ({ config: { model: `${model}-${message.params.cwd.split("/").at(-1)}`, model_reasoning_effort: "ultra" } }));
  const reader = createPrReviewAgentSettings({ spawnImpl: f.spawnImpl, now: () => time });
  const [first, duplicate] = await Promise.all([reader.resolve({}, { cwd: "/fixture/one" }), reader.resolve({}, { cwd: "/fixture/one" })]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(first, duplicate);
  first.model = "mutated-by-caller";
  assert.equal((await reader.resolve({}, { cwd: "/fixture/one" })).model, "initial-model-one");
  model = "changed-model";
  assert.equal((await reader.resolve({}, { cwd: "/fixture/one", fresh: true })).model, "changed-model-one");
  assert.equal(f.calls.length, 2);
  await reader.resolve({}, { cwd: "/fixture/two" });
  await reader.resolve({ model: "explicit" }, { cwd: "/fixture/two" });
  assert.equal(f.calls.length, 4);
  time += 16_000;
  await reader.resolve({}, { cwd: "/fixture/one" });
  assert.equal(f.calls.length, 5);
});

await check("other providers expose explicit settings and leave inherited values unknown", async () => {
  const f = fixture();
  const reader = createPrReviewAgentSettings({ spawnImpl: f.spawnImpl });
  assert.deepEqual(await reader.resolve({ provider: "claude" }), { provider: "claude", model: null, effort: null, modelSource: "unavailable", effortSource: "unavailable" });
  assert.deepEqual(await reader.resolve({ provider: "cursor", model: "custom", effort: "high" }), { provider: "cursor", model: "custom", effort: "high", modelSource: "preset", effortSource: "preset" });
  assert.equal(f.calls.length, 0);
});

await check("RPC errors never expose diagnostics; definite settings survive and error cache expires quickly", async () => {
  let time = 100;
  const f = fixture(() => ({ error: { message: "SECRET_PROVIDER_ERROR", data: { token: "SECRET_TOKEN" } } }));
  const reader = createPrReviewAgentSettings({ spawnImpl: f.spawnImpl, now: () => time });
  const value = await reader.resolve({ model: "explicit", effort: "high" });
  assert.equal(value.model, "explicit");
  assert.equal(value.effort, "high");
  assert.equal(value.modelSource, "preset");
  assert.ok(value.error && !JSON.stringify(value).includes("SECRET"));
  await reader.resolve({ model: "explicit", effort: "high" });
  assert.equal(f.calls.length, 1);
  time += 3_001;
  await reader.resolve({ model: "explicit", effort: "high" });
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every((call) => call.kills.length === 1));
});

await check("timeout, malformed output, output limit, and missing executable settle and reap the subprocess", async () => {
  for (const handler of [() => undefined, () => ({ raw: "SECRET invalid JSON\n" }), () => ({ raw: "x".repeat(2 * 1024 * 1024 + 1) })]) {
    const f = fixture(handler);
    // A failed read keeps the configured terminal effort it started from.
    const value = await createPrReviewAgentSettings({ spawnImpl: f.spawnImpl, timeoutMs: 50, terminalEffort: TERMINAL_EFFORT }).resolve({});
    assert.equal(value.model, null);
    assert.equal(value.effort, "ultra");
    assert.equal(value.modelSource, "unavailable");
    assert.ok(value.error && !JSON.stringify(value).includes("SECRET"));
    assert.deepEqual(f.calls[0].kills, ["SIGKILL"]);
  }
  const missing = await createPrReviewAgentSettings({ spawnImpl() { throw new Error("SECRET executable details"); } }).resolve({});
  assert.equal(missing.model, null);
  assert.ok(missing.error && !missing.error.includes("SECRET"));
});

await check("child and stdin failures settle instead of becoming unhandled process errors", async () => {
  for (const stream of ["child", "stdin", "stdout"]) {
    const f = fixture((_message, record) => {
      (stream === "child" ? record.child : record.child[stream]).emit("error", new Error("SECRET failure"));
    });
    const value = await createPrReviewAgentSettings({ spawnImpl: f.spawnImpl }).resolve({});
    assert.equal(value.model, null);
    assert.ok(value.error && !value.error.includes("SECRET"));
    assert.deepEqual(f.calls[0].kills, ["SIGKILL"]);
  }
});

await check("catalog pagination is bounded and missing defaults remain unknown", async () => {
  const f = fixture((message) => message.method === "config/read" ? { config: {} }
    : { data: [{ model: "not-default", isDefault: false }], nextCursor: "repeated-cursor" });
  const value = await createPrReviewAgentSettings({ spawnImpl: f.spawnImpl }).resolve({});
  assert.equal(value.model, null);
  assert.equal(value.modelSource, "unavailable");
  assert.ok(value.error);
  assert.equal(f.calls[0].messages.filter((message) => message.method === "model/list").length, 5);
  assert.deepEqual(f.calls[0].kills, ["SIGKILL"]);
});

await check("codex not installed (config.js resolved \"\"): the settings say so and nothing spawns", async () => {
  const f = fixture();
  const value = await createPrReviewAgentSettings({ codexPath: "", spawnImpl: f.spawnImpl }).resolve({});
  assert.equal(value.error, "codex not installed");
  assert.equal(value.provider, "codex");
  assert.equal(value.effort, null);
  assert.equal(value.effortSource, "unavailable");
  const configured = await createPrReviewAgentSettings({ codexPath: "", spawnImpl: f.spawnImpl, terminalEffort: TERMINAL_EFFORT }).resolve({});
  assert.equal(configured.effort, TERMINAL_EFFORT);
  assert.equal(configured.effortSource, "terminal");
  assert.equal(f.calls.length, 0);
});

console.log(`PR review agent settings: ${checks}/${checks} checks passed.`);
