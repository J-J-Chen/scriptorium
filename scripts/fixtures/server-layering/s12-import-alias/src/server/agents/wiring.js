import { scheduleRetry as readCodexThreadState } from "./recovery.js";

export const claim = (sessionId) => (readCodexThreadState(sessionId) ? "claimed" : "free");
