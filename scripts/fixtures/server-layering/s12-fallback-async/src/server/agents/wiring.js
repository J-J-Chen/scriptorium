import * as recovery from "./recovery.js";

export const deps = {
  readCodexThreadState: recovery?.readCodexThreadState ?? (async (sessionId) => sessionId),
};
