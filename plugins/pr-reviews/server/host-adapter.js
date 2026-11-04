// @ts-check
// The Reviews service's host deps over the core facades (phase 3 increment
// 3.15; server.js wired them to private terminal internals until then). A
// handle (terminals.get) is the "session" the service holds: one stable,
// read-only object per session, so its identity checks across awaits
// (pr-review-service.js sendRun) still hold. Typing needs a click: a send
// passes the click's req.userAction to each write (30 s, until its response
// is sent); a resume passes it once, checked when the resume starts (core then
// finishes it after its idle-prompt proof); a launch spawns with the id the
// click reserved at its handler's entry (terminals.reserveId), live while that
// click's response is open.
// Without either the facade refuses (user-action-required) and nothing types.
import { reviewComposerState } from "./pr-review-service.js";

export function createReviewHostAdapter({ terminals, notifications, log = console }) {
  const idOf = (handle) => (handle && typeof handle.id === "string" && handle.id ? handle.id : null);
  const refused = (what, id) => {
    try {
      log.warn?.(`[pr-reviews] ${what} on ${id} refused: no click's userAction`);
    } catch {
      /* never fails */
    }
  };
  return Object.freeze({
    reserveLaunchId: (userAction) => terminals.reserveId(userAction),
    getTerminal: (id) => terminals.get(id) ?? undefined,
    createTerminalSession: (opts) => terminals.spawn(opts),
    closeTerminalSession: (id) => terminals.close(id),
    writeTerminalInput(handle, data, userAction) {
      const id = idOf(handle);
      if (!id) return false;
      try {
        return terminals.write(id, data, userAction) === true;
      } catch (error) {
        if (error?.code !== "user-action-required") throw error;
        refused("a write", id);
        return false; // the service answers 503 input-rejected
      }
    },
    // POST-only mirror read behind a send (3.22's readFrame; the read-start
    // check is plugin-core.js readFrameOf's typedSinceRead).
    async readTerminalScreen(handle) {
      const id = idOf(handle);
      if (!id) return null;
      const read = await terminals.readFrame(id);
      if (!read) return null;
      return {
        bracketedPaste: read.modes?.bracketedPaste,
        composer: read.typedSinceRead === true ? "text" : reviewComposerState(read.frame),
      };
    },
    terminalReviewState: (handle) => terminals.processState(idOf(handle)),
    resumeAgentInTerminal: (handle, userAction) => terminals.resumeAgent(idOf(handle), userAction),
    canHibernateTerminal: (id) => terminals.canHibernate(id),
    hibernateTerminal: (id) => terminals.hibernate(id),
    restoreTerminal: (id) => terminals.restore(id),
    listLiveCwds: () => terminals.liveCwds(),
    // The service's one notification ('reviews:<runId>'), always action priority.
    notify: Object.freeze({
      upsert(partial) {
        if (!partial || typeof partial !== "object") return [];
        return notifications.ingest("reviews", [{ ...partial, priority: "action" }]);
      },
      resolve(id, reason) {
        const entityId = String(id || "");
        if (!entityId) return;
        notifications.resolve(entityId.startsWith("reviews:") ? entityId : `reviews:${entityId}`, reason);
      },
    }),
    getDndState: () => notifications.dndState("reviews"),
  });
}
