// A wrapped async reader beside a sync forwarder of the same name: the
// forwarder does not stand in for the definition, the wrapped body is read.
const memo = (fn) => fn;

export const readCodexThreadState = memo(async (sessionId) => (sessionId ? { sessionId } : null));

export const forward = {
  readCodexThreadState: (sessionId) => readCodexThreadState(sessionId),
};
