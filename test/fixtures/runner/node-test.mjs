// A fixture probe the runner runs under `node --test` (a nodeTest entry),
// tallying through the real probe-lib ($FX_PROBE_LIB) so finish() reports each
// check as a test (5.5). node --test reads every argument as a test file
// pattern, so the plan is in the copy's name, scripts/probe-fx-nt-<plan>.mjs:
// pass, fail ("a failing check" fails), hold (a listening server stays open
// past finish(): only probe-lib's unref'd exit timer ends the process). It
// appends "nt-<plan> finish <ms>" to $FX_MARKS just before finish().
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
const plan = path.basename(process.argv[1]).match(/nt-(\w+)\.mjs$/)?.[1] ?? "pass";
const name = `nt-${plan}`;
const { check, finish } = await import(process.env.FX_PROBE_LIB);
check("a first check", true);
check("a failing check", plan !== "fail", "the fixture's planned failure");
check("a last check", true);
if (plan === "hold") await new Promise((resolve) => net.createServer().listen(0, "127.0.0.1", resolve));
fs.appendFileSync(process.env.FX_MARKS, `${name} finish ${Date.now()}\n`);
finish(`probe-${name}`);
