async function readCodexThreadStateAsync(sessionId) {
  return sessionId ? { sessionId } : null;
}

export { readCodexThreadStateAsync as readCodexThreadState };
