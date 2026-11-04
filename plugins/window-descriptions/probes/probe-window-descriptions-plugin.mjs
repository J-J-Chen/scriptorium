#!/usr/bin/env node
// probe-window-descriptions-plugin.mjs — PURE unit for the window-descriptions
// plugin's wiring (phase 3 increment 3.14): the manifest's enable surface and
// its guard (config.js's old windowDescriptionsEnabled truth table: an isolated
// =1 also needs REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX), the describer chain
// (Codex first; Claude only with BOTH the claude.inferenceGateway and the
// claude.backgroundLease services, so without either it is Codex-only and the
// Claude describer is never built; a describer that can't be built drops out
// with a warning), and register(ctx) over a fake ctx: the store loaded from
// ctx.statePath, the summary hook (none for a review terminal), the request
// service core's /describe route calls, the close hook, the boot prune and the
// stop and flush. A fixture dir only; no server, no spawn. (Listed in the
// manifest's probes.unit.)
import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { stateFileRow } from "../../../plugin-sdk.js";
import { describerChain, register } from "../server/index.js";
import manifest from "../manifest.js";

const fixtureRoot = tmpDir("wd-plugin-probe", { reap: true });
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const SID = "33333333-3333-4333-8333-333333333333";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- manifest.js: the enable surface and the guard ----------------------------

check("manifest: default off, enabled by its Phase 0 row and the legacy =1, on macOS and Linux",
  manifest.id === "window-descriptions" && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.windowDescriptions.enabled" &&
    same(manifest.enableAliases, [{ env: "REPORT_VIEWER_WINDOW_DESCRIPTIONS", when: "1" }]) &&
    same(manifest.platforms, ["darwin", "linux"]),
  JSON.stringify(manifest));
check("manifest: keeps window-descriptions.json, boots after the terminal restore, stops before cswap-accounts",
  same(manifest.stateFiles, ["window-descriptions.json"]) && manifest.boot === "afterTerminalsRestored" &&
    same(manifest.stopBefore, ["cswap-accounts"]),
  JSON.stringify({ stateFiles: manifest.stateFiles, boot: manifest.boot, stopBefore: manifest.stopBefore }));
check("manifest: no routes of its own (core keeps /api/terminals/:id/describe); client and styles; probes listed",
  manifest.routePrefixes === undefined && manifest.legacyPaths === undefined &&
    manifest.client?.entry === "client/index.js" && manifest.styles === "styles.css" &&
    same(manifest.probes, { unit: ["window-description", "window-description-digest", "window-descriptions-plugin"] }),
  JSON.stringify({ client: manifest.client, styles: manifest.styles, probes: manifest.probes }));
check("manifest: probe.env turns it on through the =1 and a describer seam that is no binary",
  same(manifest.probe?.env, { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1", REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: "/dev/null" }),
  JSON.stringify(manifest.probe));

// The guard's ctx: the host's {config, isPrimary, ...}; only the codexPath row matters.
const guardCtx = (isPrimary, rows = {}) => ({ isPrimary, config: { value: (key) => rows[key] } });
const CODEX_ROW = "integrations.windowDescriptions.codexPath";
for (const [label, isPrimary, rows, ok] of [
  ["the primary, no describer seam", true, {}, true],
  ["the primary, with the seam", true, { [CODEX_ROW]: "/tmp/fx-codex" }, true],
  ["an isolated instance, no seam", false, {}, false],
  ["an isolated instance, a blank seam", false, { [CODEX_ROW]: "" }, false],
  ["an isolated instance, the seam", false, { [CODEX_ROW]: "/tmp/fx-codex" }, true],
  ["an isolated instance, only a Claude path", false, { "integrations.windowDescriptions.claudePath": "/tmp/fx-claude" }, false],
]) {
  const answer = manifest.guard(guardCtx(isPrimary, rows));
  check(`guard: ${label} -> ${ok ? "ok" : "refused"}`,
    answer?.ok === ok && (ok || /REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX/.test(answer.reason)), JSON.stringify(answer));
}

// --- describerChain: Codex first, Claude only through both services -----------

function chainWith(services, { claudePath = "/fixture/bin/claude", createClaude } = {}) {
  const built = [];
  const warned = [];
  const chain = describerChain({
    codexPath: "", claudePath, model: null, ...services,
    log: { warn: (...args) => warned.push(args.join(" ")) },
    createClaude: (options) => {
      built.push(options);
      if (createClaude) return createClaude(options);
      return { describe: async () => ({ value: {}, model: "sonnet" }), stop: async () => {} };
    },
  });
  return { names: chain.map((describer) => describer.name), built, warned, chain };
}
const gateway = Object.freeze({ create: () => ({}), describeFailure: () => "fixture failure" });
const lease = async () => ({ ok: false, reason: "fixture" });
{
  const none = chainWith({});
  check("chain: no gateway services -> Codex only, and the Claude describer is never built",
    same(none.names, ["codex"]) && none.built.length === 0 && none.warned.length === 0, JSON.stringify(none));
  const gatewayOnly = chainWith({ gateway, backgroundLease: null });
  const leaseOnly = chainWith({ gateway: null, backgroundLease: lease });
  const noFactory = chainWith({ gateway: { describeFailure: () => "x" }, backgroundLease: lease });
  check("chain: a gateway without the lease, a lease without the gateway, or no create() -> Codex only",
    [gatewayOnly, leaseOnly, noFactory].every((c) => same(c.names, ["codex"]) && c.built.length === 0),
    JSON.stringify([gatewayOnly.names, leaseOnly.names, noFactory.names]));
  const both = chainWith({ gateway, backgroundLease: lease });
  check("chain: both services -> Codex then Claude, built on the lease and the service's factory",
    same(both.names, ["codex", "claude"]) && both.built.length === 1 && both.built[0].route === lease &&
      both.built[0].createGateway === gateway.create && both.built[0].describeFailure === gateway.describeFailure &&
      both.built[0].claudePath === "/fixture/bin/claude",
    JSON.stringify(both.names));
  const noClaude = chainWith({ gateway, backgroundLease: lease }, { claudePath: "" });
  check("chain: no claude binary -> Claude drops out with a warning, Codex stays",
    same(noClaude.names, ["codex"]) && noClaude.built.length === 0 &&
      noClaude.warned.some((line) => /claude describer off: claude not installed/.test(line)),
    JSON.stringify(noClaude.warned));
  const broken = chainWith({ gateway, backgroundLease: lease }, {
    createClaude: () => { throw new TypeError("claudePath must be an absolute path"); },
  });
  check("chain: a Claude describer that throws while built drops out with a warning",
    same(broken.names, ["codex"]) && broken.warned.some((line) => /claude describer off: claudePath must be an absolute path/.test(line)),
    JSON.stringify(broken.warned));
  await Promise.allSettled([none, both].flatMap((c) => c.chain.map((describer) => describer.stop?.())));
}

// --- register(ctx) ------------------------------------------------------------

{
  const dir = path.join(fixtureRoot, "register");
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  const entry = (headline) => ({
    sessionId: SID, headline, description: `${headline}, described.`, history: [], provider: "codex", model: null,
    generatedAt: at, statKey: null, semanticKey: null, error: null,
  });
  fs.writeFileSync(path.join(dir, "window-descriptions.json"), JSON.stringify({
    version: stateFileRow("window-descriptions").version,
    entries: { "t-agent": entry("Fix the build"), "t-review": entry("Review"), "t-gone": entry("Closed while down") },
    names: {}, pending: [],
  }));
  const handle = (id, extra = {}) => Object.freeze({
    id, cwd: "/tmp", createdAt: at, closed: false, review: false, aiSignalHold: false, aiWaitOrigin: null,
    activity: Object.freeze({ state: "idle", updatedAt: at }),
    agentResume: Object.freeze({ version: 1, provider: "claude", sessionId: SID, transcriptPath: `/fixture/${SID}.jsonl` }),
    ...extra,
  });
  const live = new Map([
    ["t-agent", handle("t-agent")],
    ["t-review", handle("t-review", { review: true })],
    ["t-shell", handle("t-shell", { agentResume: null })],
  ]);
  const hooks = { activity: [], summary: [], close: [], boot: [], stops: [], flushes: [] };
  const provided = new Map();
  const asked = [];
  const ctx = {
    features: {},
    logger: quiet,
    statePath: (name) => path.join(dir, name),
    config: { value: (key) => ({ "integrations.windowDescriptions.debounceMs": 10_000 })[key] },
    caps: { tool: () => null, has: () => false, static: { platform: "linux" } },
    services: {
      get: (name) => { asked.push(name); return ({ "core.stateDir": dir, "core.stateProblems": () => {} })[name]; },
      provide: (name, value) => provided.set(name, value),
    },
    terminals: {
      get: (id) => live.get(id) ?? null,
      ids: () => [...live.keys()],
      onActivity: (fn) => hooks.activity.push(fn),
      summaryFields: (fn) => hooks.summary.push(fn),
      onClose: (fn) => hooks.close.push(fn),
    },
    lifecycle: {
      on: (phase, fn) => hooks.boot.push({ phase, fn }),
      onStop: (fn) => hooks.stops.push(fn),
      onFlush: (fn) => hooks.flushes.push(fn),
    },
  };
  register(ctx);
  const request = provided.get("window-descriptions.request");
  check("register: one activity, summary and close hook, the afterTerminalsRestored prune, a stop, a flush, the request service",
    hooks.activity.length === 1 && hooks.summary.length === 1 && hooks.close.length === 1 &&
      hooks.boot.length === 1 && hooks.boot[0].phase === "afterTerminalsRestored" &&
      hooks.stops.length === 1 && hooks.flushes.length === 1 && typeof request === "function" && provided.size === 1,
    JSON.stringify({ boot: hooks.boot.map((h) => h.phase), provided: [...provided.keys()] }));
  check("register: it asks for the two claude.* services (absent here, so the chain is Codex-only)",
    asked.includes("claude.inferenceGateway") && asked.includes("claude.backgroundLease"), JSON.stringify(asked));
  const summary = (id) => hooks.summary[0](live.get(id));
  const agent = summary("t-agent");
  check("summary hook: the stored description from ctx.statePath's window-descriptions.json",
    agent.windowDescription?.status === "ready" && agent.windowDescription.headline === "Fix the build" &&
      agent.agentTitle === null, JSON.stringify(agent));
  check("summary hook: no keys for a review terminal; null for a plain shell",
    same(summary("t-review"), {}) && same(summary("t-shell"), { windowDescription: null, agentTitle: null }),
    JSON.stringify([summary("t-review"), summary("t-shell")]));
  check("request service: missing, review and non-agent windows answer their fixed reasons",
    request("nope") === "missing" && request("t-review") === "missing" && request("t-shell") === "not-agent",
    JSON.stringify([request("nope"), request("t-review"), request("t-shell")]));
  hooks.boot[0].fn();
  hooks.flushes[0]();
  const pruned = JSON.parse(fs.readFileSync(path.join(dir, "window-descriptions.json"), "utf8"));
  check("boot prune: the entry of a window closed while the server was down goes (flushed by onFlush)",
    !("t-gone" in pruned.entries) && "t-agent" in pruned.entries, JSON.stringify(Object.keys(pruned.entries)));
  hooks.close[0](live.get("t-agent"));
  hooks.flushes[0]();
  check("close hook: a closed window's entry is dropped",
    !("t-agent" in JSON.parse(fs.readFileSync(path.join(dir, "window-descriptions.json"), "utf8")).entries) &&
      summary("t-agent").windowDescription === null);
  const stopped = hooks.stops[0]();
  check("onStop: returns the store's stop promise; afterwards the request service answers disabled",
    typeof stopped?.then === "function" && (await stopped, request("t-agent") === "disabled"));
  check("store file stays 0600", (fs.statSync(path.join(dir, "window-descriptions.json")).mode & 0o777) === 0o600);
}

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-window-descriptions-plugin");
