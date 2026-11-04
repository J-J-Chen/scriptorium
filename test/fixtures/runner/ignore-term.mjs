// A fixture probe that ignores SIGTERM and SIGINT and never ends: only the
// runner's SIGKILL after its grace ends it.
import fs from "node:fs";
const [mark = "ignore-term"] = process.argv.slice(2);
process.on("SIGTERM", () => console.log("ignoring SIGTERM"));
process.on("SIGINT", () => console.log("ignoring SIGINT"));
if (process.env.FX_PIDS) fs.appendFileSync(process.env.FX_PIDS, `${process.pid}\n`);
if (process.env.FX_MARKS) fs.appendFileSync(process.env.FX_MARKS, `${mark}\n`);
setInterval(() => {}, 1000);
