#!/usr/bin/env node
// Fake `codex` for probe-window-description-transport: `login status` reports a
// ChatGPT login; `exec` reads the prompt from stdin, appends one JSON line to
// the log named by the wrapper (argv[2]) and answers in the `codex exec --json`
// event shape. A `<log>.mode` file switches the answer: "quota" fails the turn
// the way a used-up allowance does. The answer's history names earlier work
// only for the MARKER-ALPHA session.
import fs from "node:fs";

const [log, ...args] = process.argv.slice(2);
if (args[0] === "login") {
  process.stderr.write("Logged in using ChatGPT\n");
  process.exit(0);
}
let input = "";
for await (const chunk of process.stdin) input += chunk;
let mode = "ok";
try { mode = fs.readFileSync(`${log}.mode`, "utf8").trim() || "ok"; } catch { /* default */ }
fs.appendFileSync(log, `${JSON.stringify({
  args, input, mode,
  envKeys: Object.keys(process.env).sort(),
})}\n`);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
emit({ type: "thread.started", thread_id: "fixture-thread" });
emit({ type: "turn.started" });
if (mode === "quota") {
  emit({ type: "turn.failed", error: { message: "Usage limit exceeded fake-secret-token" } });
  process.exit(1);
}
const answer = {
  headline: input.includes("MARKER-ALPHA") ? "Fixing the alpha widget" : "Fixture session",
  description: "You asked to fix the alpha widget. The agent changed it and is waiting for your review.",
  history: input.includes("MARKER-ALPHA") ? ["Read the alpha widget code"] : [],
};
emit({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } });
emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
