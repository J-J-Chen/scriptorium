// A forwarder keeps the old name but is no definition of it.
import * as recovery from "./recovery.js";

export const forward = {
  discoverCursorResume: (session) => recovery.discoverCursorResume(session),
};
