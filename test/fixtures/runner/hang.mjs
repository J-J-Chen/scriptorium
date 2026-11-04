// A fixture probe that never ends on its own; it starts a child in its process
// group (pid in $FX_PIDS) so a check can see the whole group go.
import { spawn } from "node:child_process";
import fs from "node:fs";
const [mark = "hang"] = process.argv.slice(2);
if (process.env.FX_MARKS) fs.appendFileSync(process.env.FX_MARKS, `${mark}\n`);
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
if (process.env.FX_PIDS) fs.appendFileSync(process.env.FX_PIDS, `${process.pid} ${child.pid}\n`);
console.log(`hanging ${mark}`);
setInterval(() => {}, 1000);
