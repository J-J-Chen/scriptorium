// A fixture probe that registers a temp dir in $PROBE_LEDGER (as probe-lib's
// bootProbeServer/reapOnExit do) and leaves a detached daemon naming that dir
// in its argv (its pid in $FX_PIDS), then hangs: after its timeout the runner's
// sweep must end the daemon and remove the dir.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-runner-fx-"));
fs.appendFileSync(process.env.PROBE_LEDGER, `1\t${dir}\n`);
const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", dir], { stdio: "ignore", detached: true });
daemon.unref();
fs.appendFileSync(process.env.FX_PIDS, `${daemon.pid} ${dir}\n`);
console.log("daemon up");
setInterval(() => {}, 1000);
