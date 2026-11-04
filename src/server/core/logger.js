// The server's logger (phase 4 increment 4.9). createLogger(tag) returns
// {debug, info, log, warn, error, child, raw, rawWarn}; each call writes one line,
// `<ISO ts> <LEVEL> [tag] message`, its arguments formatted as console does
// (util.format: printf `%s`, an Error's stack, several arguments joined by a
// space) and redacted (redact.js redactLog) before it is written. `log` is
// `info`, so a logger fills any `logger: console` seam unchanged.
//
// - Streams: debug, info and log go to stdout and warn and error to stderr, as
//   the console calls they replace did, through console.log / console.warn /
//   console.error looked up at each call. A tool that sends console.log to
//   stderr before importing config.js (service-env.mjs, doctor.mjs) and a probe
//   that patches a console method both still see every line.
// - A message that already opens with a bracketed tag ("[pr-reviews] …",
//   "[plugin:alpha] …") keeps it instead of gaining a second, so a module whose
//   lines carry their own tag, and the probes that pin those lines through an
//   injected fake, are unchanged by the logger it is handed.
// - raw(line) writes a protocol line exactly as given (console.log: no
//   timestamp, level, tag or redaction, and never hidden by the level): the
//   lines a probe or tool parses from column 0 (the listen line, [boot] marks,
//   [config] diagnostics, [features], [plugins] on=…, [csp], [trust]). They
//   carry names, counts and labels, never a value. rawWarn(line) is the same on
//   stderr (console.warn), for the [config] warnings probes read there.
// - configureLogging({ level }) sets the least severe level written (the
//   composition root passes logging.level once); until then it is info.
// - A call never throws: a throw at load, in the listen callback or in a timer
//   is fatal (errors.js; boot-timing.js), so it would end every boot.
// Imports node built-ins and redact.js only, never config: config.js and the
// ptyhost graph may import it (layering rule S2).
import { formatWithOptions } from "node:util";
import { redactLog } from "./redact.js";

export const LOG_LEVELS = Object.freeze(["debug", "info", "warn", "error"]);
const RANK = Object.freeze({ debug: 0, info: 1, warn: 2, error: 3 });
const SINK = Object.freeze({ debug: "log", info: "log", warn: "warn", error: "error" });
const FORMAT = Object.freeze({ colors: false });
// A bracketed tag at the start of a message: "[slack-follow] …", "[plugin:alpha] …".
const OWN_TAG_RE = /^\[[A-Za-z0-9][\w.:/-]*\](?: |$)/;

let threshold = RANK.info;

export function configureLogging({ level } = {}) {
  if (!Object.hasOwn(RANK, level)) throw new Error(`[logger] unknown level ${JSON.stringify(level)} (${LOG_LEVELS.join("|")})`);
  threshold = RANK[level];
}

export function loggingLevel() {
  return LOG_LEVELS[threshold];
}

// The text an error contributes to a line: its stack (which opens with the
// message), then each cause's message. Never the object's other own
// properties: an inspected error also prints whatever a library hung on it
// (a request, a body, headers).
// Never throws: it is evaluated in the caller, outside a log call's guard.
export function describeError(error) {
  try {
    if (!(error instanceof Error)) return String(error);
    let text = error.stack || `${error.name}: ${error.message}`;
    const seen = new Set([error]);
    for (let cause = error.cause; cause != null && !seen.has(cause); cause = cause?.cause) {
      seen.add(cause);
      let line;
      try {
        line = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
      } catch {
        line = "[undescribable cause]";
      }
      text += `\n  cause: ${line}`;
    }
    return text;
  } catch {
    return "[undescribable error]";
  }
}

function formatArgs(args) {
  try {
    return formatWithOptions(FORMAT, ...args);
  } catch {
    try {
      return args.map((arg) => String(arg)).join(" ");
    } catch {
      return "[unformattable log arguments]";
    }
  }
}

// `options.console` and `options.now` are test seams (the unit test); a
// server module takes the defaults.
export function createLogger(tag = "", options = {}) {
  const out = options.console ?? null;
  const now = options.now ?? (() => new Date());
  const sink = (method) => (out ?? console)[method];

  function write(level, args) {
    try {
      if (RANK[level] < threshold) return;
      const message = redactLog(formatArgs(args));
      const tagged = !tag || OWN_TAG_RE.test(message) ? message : `[${tag}] ${message}`;
      const method = SINK[level];
      sink(method).call(out ?? console, `${now().toISOString()} ${level.toUpperCase()} ${tagged}`);
    } catch {
      // Diagnostic only; a log line never takes the caller down.
    }
  }

  function writeRaw(method, line) {
    try {
      sink(method).call(out ?? console, String(line));
    } catch {
      // As above.
    }
  }

  const logger = {
    debug: (...args) => write("debug", args),
    info: (...args) => write("info", args),
    log: (...args) => write("info", args),
    warn: (...args) => write("warn", args),
    error: (...args) => write("error", args),
    child: (sub) => createLogger(tag ? `${tag}:${sub}` : String(sub), options),
    raw: (line) => writeRaw("log", line),
    rawWarn: (line) => writeRaw("warn", line),
  };
  return Object.freeze(logger);
}
