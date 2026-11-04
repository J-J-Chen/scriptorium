// src/server/terminals/host-protocol.js — the ptyhost protocol range and the
// host-blocked state (phase 5 increment 5.12). Import-free: terminal-host.js
// passes the range, [PTYHOST_MIN_COMPATIBLE, PTYHOST_PROTOCOL_VERSION] from
// ptyhost-protocol.js, so a probe checks the rule on any range.
//
// A daemon's HELLO v is accepted when it is an integer in [min, max]. Any other
// (a newer daemon after a rollback, an older one past a MIN raise, a HELLO with
// no v) blocks the session for this server's lifetime (the latch,
// session.hostVersionBlocked): it keeps running and capturing to disk (the
// daemon stays its transcript's only writer), viewers get the disk snapshot,
// and input and keys are refused at once, never buffered and never closed
// with 1013 (that close means "retry once the host reconnects", and this host
// never reconnects to this server). The wire is additive both ways (an old FE
// ignores the unknown frame types and fields; an old server never sends them):
//   - {type: "host-blocked", daemonVersion, supported: [min, max]}, broadcast
//     to the session's viewers when it blocks; `ready` carries the same
//     {daemonVersion, supported} as `hostBlocked` for every later connect;
//   - {type: "input-refused", reason: "host-blocked"} answers each input or key;
//   - terminalSummary and /api/diagnostics carry hostProtocol (the daemon's v,
//     null for a HELLO with none) for a blocked session only;
//   - one fyi system card (createHostBlockedCard) lists the blocked sessions:
//     posted once the boot restore settles, updated as the set changes,
//     resolved when none remain. System cards never fire an OS push.

export const HOST_BLOCKED_CARD_KEY = "ptyhost-host-blocked";

// The range rule. A literal `v === 1` would refuse every in-range version a
// later MIN..CURRENT admits; probe-ptyhost-version pins the difference.
export function hostProtocolSupported(v, [min, max]) {
  return Number.isInteger(v) && v >= min && v <= max;
}

// The HELLO's v as the session records it: a number as sent, anything else null.
export function helloProtocol(hello) {
  return typeof hello?.v === "number" && Number.isFinite(hello.v) ? hello.v : null;
}

// What the host-blocked frame and `ready`'s hostBlocked carry.
export function hostBlockedInfo(session, supported) {
  return { daemonVersion: session?.hostProtocol ?? null, supported: [supported[0], supported[1]] };
}

const protocolName = (v) => (v === null || v === undefined ? "an unknown protocol" : `protocol v${v}`);
const rangeName = ([min, max]) => (min === max ? `v${min}` : `v${min}-v${max}`);

// The card's text for rows [{label, hostProtocol}] (at least one).
export function hostBlockedCardContent(rows, supported) {
  const versions = [...new Set(rows.map((row) => row.hostProtocol ?? null))];
  const title = rows.length === 1
    ? "A terminal was started by a different version"
    : `${rows.length} terminals were started by a different version`;
  const listed = rows.map((row) => `${row.label} (${protocolName(row.hostProtocol)})`).join("; ");
  const target = versions.length === 1 && versions[0] !== null ? `a version supporting v${versions[0]}` : "the version that started each one";
  return {
    title,
    body: `${listed}. Still running and capturing; this server speaks ${rangeName(supported)}, so input is refused. ` +
      `Update or roll back to ${target}, or end the session from its window.`,
  };
}

// The one card. list() -> the blocked sessions' rows; nothing is posted or
// resolved before boot() (the restore settled), so a restart that re-blocks the
// same set leaves the earlier boot's card as it was (the store's dedupe).
export function createHostBlockedCard({ list, supported, reportSystem = () => {}, clearSystem = () => {} }) {
  let booted = false;
  function sync() {
    if (!booted) return;
    const rows = list();
    if (!rows.length) {
      clearSystem(HOST_BLOCKED_CARD_KEY);
      return;
    }
    reportSystem({
      type: HOST_BLOCKED_CARD_KEY,
      key: HOST_BLOCKED_CARD_KEY,
      priority: "fyi",
      ...hostBlockedCardContent(rows, supported),
    });
  }
  return {
    boot() {
      booted = true;
      sync();
    },
    sync,
  };
}
