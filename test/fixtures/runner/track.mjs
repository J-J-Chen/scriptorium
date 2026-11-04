// track <name> <secs>: marks itself running in $FX_RUNNING for <secs>, two
// output lines apart, and writes the others it saw running (as it starts and as
// it ends, so any two that overlap see each other) to $FX_SEEN.
import fs from "node:fs";
import path from "node:path";
const [name, secs = "1"] = process.argv.slice(2);
const dir = process.env.FX_RUNNING;
const others = () => fs.readdirSync(dir).filter((n) => n !== name);
fs.writeFileSync(path.join(dir, name), "");
const seen = new Set(others());
console.log(`${name} start`);
await new Promise((resolve) => setTimeout(resolve, Number(secs) * 1000));
for (const n of others()) seen.add(n);
console.log(`${name} end`);
fs.rmSync(path.join(dir, name));
fs.appendFileSync(process.env.FX_SEEN, `${name}:${[...seen].sort().join(",")}\n`);
