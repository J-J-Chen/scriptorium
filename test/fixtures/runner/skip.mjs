// A fixture probe that skips itself: `SKIP: <reason>`, exit 77.
import fs from "node:fs";
const [mark = "skip"] = process.argv.slice(2);
if (process.env.FX_MARKS) fs.appendFileSync(process.env.FX_MARKS, `${mark}\n`);
console.log("SKIP: needs a fixture moon");
process.exit(77);
