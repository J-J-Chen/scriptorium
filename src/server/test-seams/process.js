// The error policy's probe seams (phase 4 increment 4.10; src/server/core/errors.js).
// The composition root mounts them only on a probe instance (SCRIPTORIUM_MODE=probe)
// started with SCRIPTORIUM_TEST_PROCESS_SEAMS=1, a process-env-only row, so
// .env.local can never turn them on. 4.17 generalizes this directory.
//
// - POST /api/_test/process/reject: answers, then leaves a rejection unhandled.
//   After listen the server logs it and keeps serving.
// - POST /api/_test/process/invariant: answers, then raises an InvariantError
//   ({"via": "reject"} rejects with it instead of throwing). Either way the
//   process ends through the drained shutdown with exit code 1 and
//   `[shutdown] exit=… reason=invariant`.
// Both act once the answer has been written, so the caller always gets its 202,
// and both take JSON only (415 otherwise), like every route that ends a process.
// - ctx.rejectAtBoot: leaves a rejection unhandled right here, during module
//   load, so the boot ends with `reason=boot-rejection`.
// Imports nothing: InvariantError and the logger arrive in ctx (layering rule S2).

export function registerTestSeams(router, { InvariantError, logger = console, rejectAtBoot = false } = {}) {
  if (typeof InvariantError !== "function") throw new Error("process test seams: ctx.InvariantError is required");

  if (rejectAtBoot) {
    logger.warn("[test-seams] leaving a boot rejection unhandled");
    void Promise.reject(new Error("process test seam: a boot rejection"));
  }

  const jsonOnly = (req, res) => {
    if (req.is("application/json")) return true;
    res.status(415).json({ ok: false, error: "application/json required" });
    return false;
  };

  router.post("/api/_test/process/reject", (req, res) => {
    if (!jsonOnly(req, res)) return;
    res.once("finish", () => {
      logger.warn("[test-seams] leaving a rejection unhandled");
      void Promise.reject(new Error("process test seam: an unhandled rejection"));
    });
    res.status(202).json({ ok: true });
  });

  router.post("/api/_test/process/invariant", (req, res) => {
    if (!jsonOnly(req, res)) return;
    const via = req.body?.via === "reject" ? "reject" : "throw";
    res.once("finish", () => {
      logger.warn(`[test-seams] raising an InvariantError (${via})`);
      const error = new InvariantError("process test seam: a broken invariant");
      if (via === "reject") void Promise.reject(error);
      else setImmediate(() => {
        throw error;
      });
    });
    res.status(202).json({ ok: true, via });
  });
}
