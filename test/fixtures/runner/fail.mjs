// A red fixture probe: a failing check line, then exit 3.
import fs from "node:fs";
const [mark = "fail"] = process.argv.slice(2);
if (process.env.FX_MARKS) fs.appendFileSync(process.env.FX_MARKS, `${mark}\n`);
console.log(`  ❌ ${mark} failed on purpose`);
process.exit(3);
