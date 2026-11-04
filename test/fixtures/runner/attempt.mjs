// attempt <name> <first|always|hang-first>: counts its attempts in
// $FX_ATTEMPTS and fails (a ❌ line naming the attempt, exit 4) on the first
// one, or on every one; hang-first hangs on the first (until its timeout) and
// exits 3 at once after.
import fs from "node:fs";
const [name, when] = process.argv.slice(2);
const file = `${process.env.FX_ATTEMPTS}/${name}`;
const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1;
fs.writeFileSync(file, String(n));
if (when === "hang-first") {
  if (n > 1) process.exit(3);
  setInterval(() => {}, 1000);
} else {
  if (when === "always" || n === 1) {
    console.log(`  ❌ ${name} attempt ${n}`);
    process.exit(4);
  }
  console.log(`${name} attempt ${n} passed`);
}
