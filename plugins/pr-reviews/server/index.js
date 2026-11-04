// plugins/pr-reviews/server/index.js — the pr-reviews plugin's server entry
// (phase 3 increment 3.15; server.js held this wiring until then).
// register(ctx) builds the store, GitHub reads, legacy checkout cleanup, agent
// settings and the Reviews service over the core facades (host-adapter.js),
// serves /api/pr-reviews, registers the 'reviews' notification source and its
// floor connector and the review-terminal ownership, runs the service's start
// and core's boot migration in afterTerminalsRestored, and stops it onStop.
// 5.15: the stale launch receipts are retention's pr-reviews.launchReceipts
// provider (ctx.retention).
import fsSync from "node:fs";
import path from "node:path";
import { childEnv } from "../../../plugin-sdk.js";
import { createReviewHostAdapter } from "./host-adapter.js";
import { createPrReviewAgentSettings } from "./pr-review-agent-settings.js";
import { createPrReviewCheckout } from "./pr-review-checkout.js";
import { createPrReviewGithub } from "./pr-review-github.js";
import { registerPrReviewRoutes } from "./pr-review-routes.js";
import { createPrReviewService } from "./pr-review-service.js";
import { createPrReviewStore } from "./pr-review-store.js";

// gh: an explicit override (the row, from the env or the env file) verbatim, so
// a probe's seam is never swapped for a gh found elsewhere; else what
// capabilities.js located (PATH, then the known dirs); else a bare "gh".
export function ghPathFor(ctx) {
  return ctx.config.value("integrations.prReviews.ghPath") || ctx.caps.tool("gh")?.path || "gh";
}

// Every STATE_DIR/pr-reviews*/checkouts root (the old per-run checkouts).
export function checkoutRoots(stateDir, root) {
  const roots = new Set([path.join(root, "checkouts")]);
  try {
    for (const entry of fsSync.readdirSync(stateDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("pr-reviews")) roots.add(path.join(stateDir, entry.name, "checkouts"));
    }
  } catch {
    /* no state dir yet: only the default root */
  }
  return [...roots];
}

// The probe seam reviews.testHibernateMs (a number >= 200, or unset): how long a
// done PR's session sits unused before it hibernates, the sweep at a quarter
// of it (at least 100 ms); unset, the service's 30 min and 60 s.
export function hibernateTimings(testHibernateMs) {
  return Number.isFinite(testHibernateMs)
    ? { hibernateQuietMs: testHibernateMs, hibernateSweepMs: Math.max(100, Math.floor(testHibernateMs / 4)) }
    : {};
}

// The afterTerminalsRestored hook's body: the service's start, then core's
// migration for the review terminals it names. Best effort like the lifecycle
// table's steps: a throw is logged and never fails the plugin (markFailed would
// withdraw the ownership the isolation needs while the service's bare timers
// kept running). Returns core's {stamped, hotDropped}, or null.
export function startAndClaim({ service, reviewOwners, logger }) {
  let result;
  try {
    result = service.start();
  } catch (error) {
    logger.error?.("Reviews start failed:", error?.message || error);
    return null;
  }
  const ids = Array.isArray(result?.reviewTerminalIds) ? result.reviewTerminalIds : [];
  if (!ids.length) return null;
  try {
    return reviewOwners.claim(ids);
  } catch (error) {
    logger.error?.("Reviews migration failed:", error?.message || error);
    return null;
  }
}

export function register(ctx) {
  const stateDir = ctx.services.get("core.stateDir");
  const root = ctx.statePath("pr-reviews");
  const assertPathAllowed = ctx.services.get("core.assertPathAllowed");
  const host = createReviewHostAdapter({ terminals: ctx.terminals, notifications: ctx.notifications, log: console });
  const agentSettings = createPrReviewAgentSettings({
    codexPath: ctx.caps.tool("codex")?.path || "",
    env: childEnv({ PATH: ctx.services.get("core.terminalPath") }, { purpose: "tool" }),
    terminalEffort: String(ctx.config.value("agents.codexEffort") ?? "").trim() || null,
  });
  const checkout = createPrReviewCheckout({ root: path.join(root, "checkouts"), assertPathAllowed });
  const service = createPrReviewService({
    enabled: true,
    store: createPrReviewStore({
      filePath: ctx.statePath("pr-reviews.json"),
      // No built-in mapping: Settings maps each repository to a local checkout.
      defaultRepositories: [],
      // Loads through state-files.js (row pr-reviews, readOnly).
      backupDir: path.join(stateDir, "backups"),
      onStateProblem: ctx.services.get("core.stateProblems"),
    }),
    github: createPrReviewGithub({ ghPath: ghPathFor(ctx), log: console }),
    checkout,
    launchDirectory: path.join(root, "launches"),
    checkoutRoots: checkoutRoots(stateDir, root),
    ...host,
    ...hibernateTimings(ctx.config.value("reviews.testHibernateMs")),
    resolveAgentSettings: agentSettings.resolve,
    assertPathAllowed,
    // Bypass only with the owner's =1 (phase 0 increment 0.10); the
    // descriptor carries it to the terminal's claim helper.
    codexPermission: ctx.config.value("agents.reviewsCodexBypass") === true ? "bypass" : "sandbox",
    now: () => Date.now(),
    // console, as before: the owner greps "[pr-reviews] ..." in launchd.out.log.
    log: console,
    refreshMs: 60_000,
  });

  ctx.notifications.registerSource({ id: "reviews", dndBell: true });
  // The floor that re-offers the service's current partials (discover-only:
  // the service resolves). false with the store off.
  ctx.notifications.registerConnector({
    source: "reviews",
    reconcileIntervalMs: 30000,
    reconcile: async () => ((await service.notificationPartials?.()) || []).map((partial) => ({ ...partial, priority: "action" })),
    health: () => ({ state: "connected" }),
  });
  ctx.reviewOwners.register((id) => service.ownsTerminal(id));
  ctx.reviewOwners.onActivity((handle, state, previousState) => service.onTerminalActivity(handle, state, previousState));
  registerPrReviewRoutes(ctx.router, { service, bodyErrors: ctx.bodyErrors });
  // Retention (5.15): the launch receipts the manual cleanup would remove, as
  // pr-reviews.launchReceipts (nothing registered without a retention core).
  ctx.retention?.register({
    name: "launchReceipts",
    label: "Review launch receipts",
    ...checkout.launchReceiptRetention({ input: () => service.launchReceiptInput(), stateDir }),
  });
  // Start order 5 (lifecycle "plugins afterTerminalsRestored", before
  // window-descriptions' prune): terminals restored; the task store's spool
  // replay (120) and the hot floor (140) not yet run.
  ctx.lifecycle.on("afterTerminalsRestored", () => {
    startAndClaim({ service, reviewOwners: ctx.reviewOwners, logger: ctx.logger });
  });
  // Synchronous; an in-flight hibernate sweep is not awaited (as before).
  ctx.lifecycle.onStop(() => service.stop());
}
