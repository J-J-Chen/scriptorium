// plugins/window-descriptions/server/index.js — the window-descriptions
// plugin's server entry (phase 3 increment 3.14; server.js built all of this
// inline until then). register(ctx) builds the describer chain and the store
// (window-description.js), loads the store, and hooks it to the terminals
// facade: activity edges (non-review only, synchronous), the terminal summary's
// windowDescription/agentTitle, closes, and the boot prune once the terminals
// are restored. It provides window-descriptions.request, which core's
// POST /api/terminals/:id/describe calls: a plugin's routes are literal paths,
// so the router cannot own a /:id/ URL, and core keeps the route (off, it
// answers "disabled" as it always did).
import path from "node:path";
import {
  chmodPrivate, createCodexStructuredRunner, createDebouncedSaver, nativeCodexPath, writeAtomicJson,
} from "../../../plugin-sdk.js";
import { claudeDescriber, codexDescriber, createWindowDescriptions } from "./window-description.js";
import { createClaudeDescriber } from "./window-description-claude.js";

// Codex first on its own pool (so descriptions never make Ask Slack busy), then
// Claude, only through the cswap-accounts plugin: the claude.inferenceGateway factory
// ({create, describeFailure}) and the claude.backgroundLease route, which the
// cswap-accounts plugin provides while on (registered first, 3.18). Without
// both the chain is Codex-only, never a plain `claude -p` on the default login
// (that would write the digest into ~/.claude/projects and history).
// A describer that can't be built (e.g. a relative binary path in .env.local)
// drops out of the chain with a warning instead of failing the plugin.
export function describerChain({
  codexPath = "", claudePath = "", model = null, gateway = null, backgroundLease = null, log = console,
  createClaude = createClaudeDescriber,
} = {}) {
  const build = (name, make) => {
    try {
      return [make()];
    } catch (error) {
      log.warn(`[window-descriptions] ${name} describer off:`, error?.message || error);
      return [];
    }
  };
  const claudeRoutable = typeof gateway?.create === "function" && typeof backgroundLease === "function";
  return [
    // The platform binary, not the npm launcher, and a login check reused for
    // hours while ~/.codex/auth.json is untouched: ~0.5-2s per call.
    // An empty codex path (not installed) stays in the chain: its runner answers
    // codex_unavailable ("Codex is not installed …") without spawning.
    ...build("codex", () => codexDescriber(createCodexStructuredRunner({
      codexPath: nativeCodexPath(codexPath), maxConcurrent: 2,
      runtimePrefix: "rv-window-desc-codex-", statusCacheMs: 6 * 60 * 60_000,
      model,
    }), { model })),
    ...(claudeRoutable ? build("claude", () => {
      if (!claudePath) throw new Error("claude not installed");
      return claudeDescriber(createClaude({
        claudePath, route: backgroundLease, createGateway: gateway.create,
        ...(typeof gateway.describeFailure === "function" ? { describeFailure: gateway.describeFailure } : {}),
      }));
    }) : []),
  ];
}

export function register(ctx) {
  const value = (key) => ctx.config.value(key);
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const debounceMs = value("integrations.windowDescriptions.debounceMs");
  // config.js CODEX_DEFAULTS.model: --model, or null for the CLI's default.
  const model = text(value("agents.codexModel")) || null;
  const store = createWindowDescriptions({
    enabled: true,
    path: ctx.statePath("window-descriptions.json"),
    // The facade's frozen handles (plugin-core.js handleFor): get answers null
    // once a terminal is gone.
    terminals: Object.freeze({
      get: (id) => ctx.terminals.get(id),
      has: (id) => ctx.terminals.get(id) !== null,
    }),
    isReviewTerminal: (session) => session?.review === true,
    describers: describerChain({
      codexPath: value("integrations.windowDescriptions.codexPath") || ctx.caps.tool("codex")?.path || "",
      claudePath: value("integrations.windowDescriptions.claudePath") || ctx.caps.tool("claude")?.path || "",
      model,
      gateway: ctx.services.get("claude.inferenceGateway") ?? null,
      backgroundLease: ctx.services.get("claude.backgroundLease") ?? null,
      log: ctx.logger,
    }),
    writeAtomicJson, createDebouncedSaver, chmodPrivate,
    backupDir: path.join(ctx.services.get("core.stateDir"), "backups"),
    onStateProblem: ctx.services.get("core.stateProblems"),
    debounceMs: Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : 4000,
  });
  store.load();
  // Synchronous and O(1): the /signal route that ends in an activity edge never awaits.
  ctx.terminals.onActivity((session, state, previousState, options) =>
    store.onActivity(session, state, previousState, options));
  // Map lookups only: it runs for every terminal on every poll. No keys for a
  // review terminal (the FE then shows no describe button).
  ctx.terminals.summaryFields((session) => store.summaryFor(session));
  // A closed window: its pending or in-flight call is cancelled, its entry dropped.
  ctx.terminals.onClose((session) => store.forget(session.id));
  // Entries of windows closed while the server was down go; the windows owed a
  // description at the last stop are armed again.
  ctx.lifecycle.on("afterTerminalsRestored", () => store.prune(ctx.terminals.ids()));
  // Ahead of the cswap-accounts gateway (manifest stopBefore: the cswap-accounts plugin's
  // stop follows): an in-flight Claude call is discarded, not a failure.
  ctx.lifecycle.onStop(() => store.stop());
  ctx.lifecycle.onFlush(() => {
    store.flush();
  });
  ctx.services.provide("window-descriptions.request", (id) => store.request(id));
}
