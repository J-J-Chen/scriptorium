// A green fixture probe (probe-runner): one RAN line naming how it was run,
// its first argument appended to $FX_MARKS (so a check can tell it ran).
import fs from "node:fs";
import path from "node:path";
const [mark = "pass", ...rest] = process.argv.slice(2);
if (process.env.FX_MARKS) fs.appendFileSync(process.env.FX_MARKS, `${mark}\n`);
console.log(`RAN ${JSON.stringify({
  mark,
  args: rest,
  file: path.relative(process.cwd(), process.argv[1]),
  cwd: process.cwd(),
  ptyhost: process.env.REPORT_VIEWER_PTYHOST ?? null,
  ledger: Boolean(process.env.PROBE_LEDGER),
  chrome: process.env.CHROME_PATH ?? null,
})}`);
