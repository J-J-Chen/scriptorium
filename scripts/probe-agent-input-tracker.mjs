#!/usr/bin/env node
// probe-agent-input-tracker.mjs — PURE unit for the VT input-escape state machine.
// Sequences fed here must be fully SWALLOWED (never reach the agent's submit
// buffer); real typed text and the Enter/ctrl-c/backspace control chars must PASS
// through; a bare Up arms history recall.
import { stepAiInputEscape } from "../agent-input-tracker.js";
import { check, finish } from "./probe-lib.mjs";

// Feed a string char-by-char from an initial state; return the final state, the
// chars that PASSED (not swallowed), and the historyRecall signals seen.
function run(input, state = null) {
  const passed = [];
  const recalls = [];
  for (const ch of input) {
    const r = stepAiInputEscape(state, ch);
    state = r.state;
    if (r.historyRecall) recalls.push(r.historyRecall);
    if (!r.swallow) passed.push(ch);
  }
  return { state, passed: passed.join(""), recalls };
}

const ESC = "";

// 1. CSI arrows fully swallowed; a bare Up arms recall
{
  const up = run(`${ESC}[A`);
  check("CSI up arrow fully swallowed", up.passed === "" && up.state === null);
  check("CSI up arrow arms history recall", up.recalls.includes("arm"));
  const down = run(`${ESC}[B`);
  check("CSI down arrow swallowed, no recall arm", down.passed === "" && !down.recalls.includes("arm"));
  const right = run(`${ESC}[C`);
  check("CSI right swallowed", right.passed === "" && right.state === null);
}

// 2. SS3 (application cursor keys)
{
  const up = run(`${ESC}OA`);
  check("SS3 up swallowed + arms recall", up.passed === "" && up.state === null && up.recalls.includes("arm"));
  const pf = run(`${ESC}OP`);
  check("SS3 F1 swallowed, no arm", pf.passed === "" && !pf.recalls.includes("arm"));
}

// 3. OSC terminated by BEL and by ST
{
  const bel = run(`${ESC}]0;my title`);
  check("OSC + BEL fully swallowed -> ground", bel.passed === "" && bel.state === null);
  const st = run(`${ESC}]0;my title${ESC}\\`);
  check("OSC + ST (ESC backslash) fully swallowed -> ground", st.passed === "" && st.state === null);
  const c1st = run(`${ESC}]0;t`);
  check("OSC + C1 ST fully swallowed", c1st.passed === "" && c1st.state === null);
}

// 4. DCS / APC / PM / SOS control strings
{
  const dcs = run(`${ESC}P1$r0m${ESC}\\`);
  check("DCS string + ST swallowed", dcs.passed === "" && dcs.state === null);
  const apc = run(`${ESC}_payload${ESC}\\`);
  check("APC string + ST swallowed", apc.passed === "" && apc.state === null);
}

// 5. Legacy X10 mouse report: CSI M + three payload bytes
{
  const mouse = run(`${ESC}[M !!`); // ' ', '!', '!' are the 3 encoded bytes
  check("x10 mouse (CSI M + 3 bytes) fully swallowed", mouse.passed === "" && mouse.state === null);
  const short = run(`${ESC}[M !`); // only 2 payload bytes fed
  check("x10 mouse mid-payload stays in x10 state (split-safe)", short.passed === "" && short.state === "x10-1");
}

// 6. CAN / SUB abort a sequence
{
  const can = run(`${ESC}[`);
  check("CAN aborts CSI (swallowed, back to ground)", can.passed === "" && can.state === null);
  const sub = run(`${ESC}]abc`);
  check("SUB aborts OSC (swallowed, back to ground)", sub.passed === "" && sub.state === null);
}

// 7. ESC restarts tracking (and resets recall)
{
  const r = run(`${ESC}[${ESC}`); // ESC mid-CSI restarts to esc
  check("ESC mid-sequence restarts to esc (swallowed)", r.passed === "" && r.state === "esc" && r.recalls.includes("reset"));
}

// 8. A control char terminates a LONE Esc and PASSES THROUGH (Enter still submits)
{
  const enter = run(`${ESC}\r`);
  check("lone ESC then Enter: Enter passes through", enter.passed === "\r" && enter.state === null);
  const ctrlc = run(`${ESC}`);
  check("lone ESC then ctrl-c: ctrl-c passes through", ctrlc.passed === "" && ctrlc.state === null);
}

// 9. Sequence split across two feeds (state persists on the session)
{
  const a = run(`${ESC}[`); // first ws message
  check("split: partial CSI leaves state csi-start", a.passed === "" && a.state === "csi-start");
  const b = run("A", a.state); // second ws message
  check("split: continuation A swallowed + arms recall", b.passed === "" && b.state === null && b.recalls.includes("arm"));
}

// 10. Ordinary typed text passes through; alt-chord is swallowed
{
  const typed = run("hello");
  check("plain typed text passes through untouched", typed.passed === "hello" && typed.state === null);
  const alt = run(`${ESC}a`); // Alt-a
  check("alt-chord (ESC + printable) swallows the one char", alt.passed === "" && alt.state === null);
  const mixed = run(`hi${ESC}[Dthere`); // text, left-arrow, text
  check("text + embedded arrow: only the arrow is swallowed", mixed.passed === "hithere");
}

// 11. C1 introducers from ground
{
  const c1csi = run("" + "A");
  check("C1 CSI (0x9b) introducer swallowed + arms recall on A", c1csi.passed === "" && c1csi.state === null && c1csi.recalls.includes("arm"));
}

finish("probe-agent-input-tracker");
