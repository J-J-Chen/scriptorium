// @ts-check
// Per-viewer output credits. A browser returns credits only after xterm has
// parsed a data frame; slow/background viewers cannot grow xterm's write queue
// without bound. The live terminal keeps running independently of its viewers.

const DEFAULT_WINDOW_CHARS = 256 * 1024;
const DEFAULT_CHUNK_CHARS = 64 * 1024;
const DEFAULT_MAX_QUEUED_CHARS = 8 * 1024 * 1024;
const DEFAULT_MAX_QUEUED_MESSAGES = 1024;

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function createTerminalOutputFlow({
  send: sendMessage,
  close,
  windowChars = DEFAULT_WINDOW_CHARS,
  chunkChars = DEFAULT_CHUNK_CHARS,
  maxQueuedChars = DEFAULT_MAX_QUEUED_CHARS,
  maxQueuedMessages = DEFAULT_MAX_QUEUED_MESSAGES,
}) {
  windowChars = positiveInteger(windowChars, DEFAULT_WINDOW_CHARS);
  chunkChars = Math.min(windowChars, positiveInteger(chunkChars, DEFAULT_CHUNK_CHARS));
  maxQueuedChars = positiveInteger(maxQueuedChars, DEFAULT_MAX_QUEUED_CHARS);
  maxQueuedMessages = positiveInteger(maxQueuedMessages, DEFAULT_MAX_QUEUED_MESSAGES);

  let queue = [];
  let head = 0;
  let inFlight = 0;
  let queuedLiveChars = 0;
  let hasReplay = false;
  let pumping = false;
  let disposed = false;

  function dispose() {
    disposed = true;
    queue = [];
    head = 0;
    inFlight = 0;
    queuedLiveChars = 0;
  }

  function overflow() {
    if (disposed) return;
    // Clear retained payloads before closing: close callbacks can run inline.
    dispose();
    close(4001, "terminal output backlog exceeded");
  }

  function advance() {
    queue[head] = null;
    head += 1;
    if (head === queue.length) {
      queue = [];
      head = 0;
    } else if (head >= 1024 && head * 2 >= queue.length) {
      queue = queue.slice(head);
      head = 0;
    }
  }

  function pump() {
    if (pumping || disposed) return;
    pumping = true;
    try {
      while (!disposed && head < queue.length) {
        const entry = queue[head];
        if (!entry.isData) {
          advance();
          sendMessage(entry.message);
          continue;
        }

        const data = entry.message.data;
        const available = windowChars - inFlight;
        if (entry.offset < data.length && available <= 0) break;
        let end = entry.offset + Math.min(chunkChars, available, data.length - entry.offset);
        // Keep a Unicode code point together when the configured window/chunk
        // can hold it. With one credit left, wait for another acknowledgment.
        if (end > entry.offset && end < data.length && chunkChars >= 2) {
          const before = data.charCodeAt(end - 1);
          const after = data.charCodeAt(end);
          if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
            end -= 1;
            if (end === entry.offset) break;
          }
        }
        const chunk = data.slice(entry.offset, end);
        const more = end < data.length;
        entry.offset = end;
        inFlight += chunk.length;
        if (!entry.isReplay) queuedLiveChars -= chunk.length;
        if (!more) advance();
        // Bookkeeping precedes send, so even a synchronous test transport can
        // acknowledge the frame or enqueue another message without reordering.
        sendMessage({ ...entry.message, data: chunk, more });
      }
    } finally {
      pumping = false;
    }
  }

  function send(message) {
    if (disposed) return false;
    const isData = message?.type === "data" && typeof message.data === "string";
    const isReplay = isData && !hasReplay;
    if (isData) {
      hasReplay = true;
      if (!isReplay) queuedLiveChars += message.data.length;
    }
    queue.push({ message, isData, isReplay, offset: 0 });
    // Replay is already one bounded server snapshot (or transcript tail). It
    // can exceed the live backlog cap; rejecting it would reconnect forever.
    // Message count also bounds an otherwise unbounded run of control frames.
    if (queuedLiveChars > maxQueuedChars || queue.length - head > maxQueuedMessages) {
      overflow();
      return false;
    }
    pump();
    return !disposed;
  }

  function ack(chars) {
    if (disposed || !Number.isSafeInteger(chars) || chars <= 0 || chars > inFlight) {
      return false;
    }
    inFlight -= chars;
    pump();
    return true;
  }

  return { send, ack, dispose };
}
