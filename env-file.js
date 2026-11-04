// env-file.js — the one formatter of a `KEY=value` env-file line (phase 0
// increment 0.4). Connect wrote the env files with it until 2.6b, which moved
// that write to STATE_DIR/secrets.json; `scripts/secrets.mjs export-env` now
// uses it to write the rollback env file.
//
// - A value is one line: CR, LF or NUL throws an error with `status: 400` (a
//   newline would plant a second KEY=value line in the file every boot reads).
// - A value containing `#`, whitespace or a leading/trailing quote is written
//   double-quoted. config.js loadLocalEnvFiles strips one surrounding quote pair
//   and keeps the inside verbatim, so the value reads back identically (an
//   unquoted ` #` would start a comment there; a quoted one is kept).
//
// Import-free, so a pure probe or a CLI can import it.
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function badValue(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

// The exact line written for `key`/`value` (no trailing newline). Throws a
// status-400 error for a value that cannot live on one line.
export function formatEnvLine(key, value) {
  if (!KEY_RE.test(String(key))) throw new TypeError(`invalid env key: ${key}`);
  const text = String(value ?? "");
  if (/[\r\n\0]/.test(text)) throw badValue(`${key} must be a single line (no CR, LF or NUL).`);
  const quote = /[#\s]/.test(text) || /^["']|["']$/.test(text);
  return `${key}=${quote ? `"${text}"` : text}`;
}
