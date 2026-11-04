// A green fixture probe that leaves a temp dir named with its PROBE_RUN_ID
// (probe-runner's leak check, 5.2): the runner notes it, or fails the probe
// under CI=true. Its RAN line names the run id it was given.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const runId = process.env.PROBE_RUN_ID ?? null;
fs.mkdirSync(path.join(os.tmpdir(), `rv-leak-${runId}-fixture`));
console.log(`RAN ${JSON.stringify({ runId })}`);
