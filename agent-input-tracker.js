// @ts-check
// agent-input-tracker.js — the pure VT input-escape state machine
// observeAiInput (agent-activity.js) steps. Keystroke escape sequences
// (arrows/PgUp/F-keys, mouse reports), terminal protocol replies (OSC/DCS/SOS/PM/
// APC), and alt-chords must NOT land in the agent's submit buffer — otherwise a
// later empty Enter becomes a phantom submit (and mouse/history payloads poison
// the buffer). The caller keeps the state on the session (any sequence can
// split across ws messages) and applies the historyRecall signal.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).
//
// stepAiInputEscape(state, character) -> { state, swallow, historyRecall }
//   state         : the next escape-tracking state (was session.aiInputEsc)
//   swallow       : true if this char is part of a sequence (skip input handling)
//   historyRecall : 'arm'  -> armAiHistoryRecall(session)  (a bare Up press)
//                   'reset'-> session.aiInputHistoryRecall = null (new sequence)
//                   null   -> no history-recall action

export function stepAiInputEscape(state, character) {
  // --- active control strings (OSC / DCS / SOS / PM / APC) ---
  if (state === "osc" || state === "string") {
    const baseState = state;
    if (character === "" || (baseState === "osc" && character === "")) {
      return { state: null, swallow: true, historyRecall: null }; // C1 ST or OSC BEL
    }
    if (character === "") return { state: `${baseState}-st`, swallow: true, historyRecall: null };
    if (character === "" || character === "") {
      return { state: null, swallow: true, historyRecall: null }; // CAN / SUB abort
    }
    // Other C0/payload bytes stay inside the control string (swallow, keep state).
    return { state, swallow: true, historyRecall: null };
  }
  if (state === "osc-st" || state === "string-st") {
    const baseState = state.slice(0, -3);
    if (character === "\\" || character === "") return { state: null, swallow: true, historyRecall: null };
    if (character === "" || character === "") return { state: null, swallow: true, historyRecall: null };
    if (character === "") return { state, swallow: true, historyRecall: null }; // stay in -st
    return { state: baseState, swallow: true, historyRecall: null }; // ESC + other -> back to base
  }
  if (state && state.startsWith("x10-")) {
    if (character === "") return { state: "esc", swallow: true, historyRecall: null };
    if (character >= " ") {
      const remaining = Number(state.slice("x10-".length)) - 1;
      return { state: remaining > 0 ? `x10-${remaining}` : null, swallow: true, historyRecall: null };
    }
    state = null; // a C0 control byte terminates x10 early; fall through to ground
  }

  if (state) {
    // states: esc | csi-start | csi | ss3
    if (character === "") {
      return { state: "esc", swallow: true, historyRecall: "reset" }; // Esc again — restart
    }
    if (character < " ") {
      if (state === "csi-start" || state === "csi" || state === "ss3") {
        if (character === "" || character === "") {
          return { state: null, swallow: true, historyRecall: null }; // CAN / SUB abort
        }
        // Other C0 executes without leaving CSI/SS3 (keep state so a reply's
        // printable tail after an embedded control can't enter the buffer).
        return { state, swallow: true, historyRecall: null };
      }
      // "esc" + a C0 control char = a LONE Esc keypress; terminate and let the
      // control char (\r, ctrl-c, backspace) reach input handling.
      state = null;
    } else if (state === "csi-start" || state === "csi") {
      if (character >= "@" && character <= "~") {
        const plainHistoryUp = state === "csi-start" && character === "A";
        // Legacy X10 mouse is CSI M + three encoded bytes (unlike SGR mouse).
        const next = state === "csi-start" && character === "M" ? "x10-3" : null;
        return { state: next, swallow: true, historyRecall: plainHistoryUp ? "arm" : null };
      }
      return { state: "csi", swallow: true, historyRecall: null };
    } else if (state === "ss3") {
      return { state: null, swallow: true, historyRecall: character === "A" ? "arm" : null };
    } else {
      // "esc" + printable: a sequence introducer or an alt-chord payload char.
      if (character === "[") return { state: "csi-start", swallow: true, historyRecall: null };
      if (character === "O") return { state: "ss3", swallow: true, historyRecall: null };
      if (character === "]") return { state: "osc", swallow: true, historyRecall: null };
      if ("PX^_".includes(character)) return { state: "string", swallow: true, historyRecall: null };
      return { state: null, swallow: true, historyRecall: null }; // alt-chord: swallow one char
    }
  }

  // --- ground state (state falsy, or fell through from x10/lone-esc) ---
  if (character === "") return { state: "esc", swallow: true, historyRecall: "reset" };
  if (character === "") return { state: "csi-start", swallow: true, historyRecall: "reset" };
  if (character === "") return { state: "ss3", swallow: true, historyRecall: "reset" };
  if (character === "") return { state: "osc", swallow: true, historyRecall: "reset" };
  if ("".includes(character)) return { state: "string", swallow: true, historyRecall: "reset" };
  if (character === "") return { state: null, swallow: true, historyRecall: "reset" }; // stray C1 ST
  // Not part of any escape sequence — reach the caller's input handling.
  return { state: null, swallow: false, historyRecall: null };
}
