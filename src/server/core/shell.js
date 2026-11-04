// @ts-check
// POSIX shell quoting (phase 4 increment 4.8): the one shellQuote, replacing
// the byte-identical copies in notification-os.js, viewer-bin.js,
// scripts/service-env.mjs, agent-resume.js (shellQuoteAgentArg) and
// agent-launch.js (shellJoin). test/unit/shell.test.mjs fails a new inline copy
// in server source; probes keep their own (they test the shipped bytes).
//
// shellQuote(value): one shell word. String(value) wrapped in single quotes,
// each ' written as '\'' (close, escaped quote, reopen). Nothing else is
// special inside single quotes ($, `, \, newlines, unicode pass through), so
// the word reads back as exactly String(value); "" becomes ''.
// Imports nothing (layering rule S2).

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}
