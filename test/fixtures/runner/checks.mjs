// checks <name> <plan>: a fixture probe that tallies its checks through the
// real probe-lib ($FX_PROBE_LIB), so finish() writes the PROBE_RESULT tally a
// known-flake retry reads. Attempt N (counted in $FX_ATTEMPTS) takes the Nth
// outcome of the plan ($FX_PLAN over the arg; comma-separated, the last
// repeats): pass, known ("a known check" fails), other ("an unlisted check"
// fails), mixed (both), crash (throws before any tally), skip (exit 77),
// forged (an all-known tally under another pid, then exit 1).
import fs from "node:fs";
const [name, arg] = process.argv.slice(2);
const file = `${process.env.FX_ATTEMPTS}/${name}`;
const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1;
fs.writeFileSync(file, String(n));
const plan = (process.env.FX_PLAN || arg).split(",");
const outcome = plan[Math.min(n, plan.length) - 1];
if (outcome === "crash") throw new Error(`${name} crashed on attempt ${n}`);
if (outcome === "skip") {
  console.log(`SKIP: ${name} skipped on attempt ${n}`);
  process.exit(77);
}
if (outcome === "forged") {
  // What a nested probe-lib process would leave: not this process's tally.
  fs.writeFileSync(process.env.PROBE_RESULT, JSON.stringify({ pid: process.pid + 1, label: name, passed: 2, total: 3, failed: ["a known check"] }));
  process.exit(1);
}
const { check, finish } = await import(process.env.FX_PROBE_LIB);
check("a steady check", true);
check("a known check", !["known", "mixed"].includes(outcome));
check("an unlisted check", !["other", "mixed"].includes(outcome));
finish(`probe-${name}`);
