import * as recovery from "./recovery.js";

export const deps = {
  readCodexThreadState: (sessionId) => recovery.readCodexThreadStateAsync(sessionId),
};
