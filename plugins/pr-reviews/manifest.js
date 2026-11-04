// @ts-check
// plugins/pr-reviews/manifest.js — Reviews (phase 3 increments 3.15 and 3.16;
// docs/agents/pr-reviews.md "The plugin (3.15)", the owner enable map in
// docs/agents/plugins.md). Light: imports nothing.
//
// The Reviews service, its GitHub reads, store, legacy checkout cleanup, agent
// settings and /api/pr-reviews, over the core facades (plugin-core.js), and
// (3.16) its FE client: the Reviews page (o, O), the chip, the nav group and the
// `reviews` opener. Off, /api/pr-reviews is the host's 503 stub, the loader
// fetches neither the client nor styles.css, and review terminals stay isolated
// by their durable purpose flag alone.
//
// Enabled by its Phase 2 row (SCRIPTORIUM_ or REPORT_VIEWER_PR_REVIEWS=1, or
// settings.json). The guard is config.js's old prReviewsEnabled wall: the
// primary, or an isolated instance with an explicit gh (the probes' fake
// REPORT_VIEWER_PR_REVIEWS_GH), so a probe boot never polls the real account.
export default {
  id: "pr-reviews",
  title: "Reviews",
  platforms: ["darwin", "linux"],
  // Before window-descriptions (100): its afterTerminalsRestored hook stamps
  // review terminals first; stops after it. The id tie-break at 100 would give
  // the same order; 95 says it.
  order: 95,
  defaultEnabled: false,
  settingsKey: "integrations.prReviews.enabled",
  enableAliases: [{ env: "REPORT_VIEWER_PR_REVIEWS", when: "1" }],
  guard: (ctx) =>
    ctx.isPrimary || Boolean(ctx.config.value("integrations.prReviews.ghPath"))
      ? { ok: true }
      : { ok: false, reason: "an isolated instance polls GitHub only through its _GH probe seam" },
  optional: { tools: ["gh"] },
  routePrefixes: ["/api/pr-reviews"],
  // STATE_DIR/pr-reviews.json and STATE_DIR/pr-reviews/ keep their paths.
  stateFiles: ["pr-reviews.json", "pr-reviews"],
  notifications: { sources: [{ id: "reviews", dndBell: true }] },
  // The FE client (3.16): the Reviews page, its settings modal and the chip's
  // dropdown as ladder pages, o (O), the nav group and the opener. Since 4.28b
  // its modules live in client/legacy/ (out of public/js) and its markup in
  // client/markup.js (out of index.html: the client renders it at its slots);
  // the /js/ modules that tree still imports are its
  // scripts/fixtures/fe-legacy-imports.json budget. styles.css is the page's
  // (public/reviews.css until 3.16).
  client: { entry: "client/index.js" },
  styles: "styles.css",
  // The Reviews start and core's boot migration, before the spool replay.
  boot: "afterTerminalsRestored",
  probes: { unit: ["pr-review-store", "pr-review-checkout", "pr-review-agent-settings", "pr-review-queue", "pr-reviews-plugin"] },
  // plugins-off's on-leg: the seam makes the isolated probe server eligible; its
  // poll execs /dev/null (EACCES, a logged poll error) and the agent preview
  // never runs the owner's Codex.
  probe: { env: { REPORT_VIEWER_PR_REVIEWS: "1", REPORT_VIEWER_PR_REVIEWS_GH: "/dev/null", REPORT_VIEWER_REAL_CODEX: "/dev/null" } },
};
