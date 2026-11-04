// Fake `claude -p --output-format json` for probe-window-description-claude.
// No credentials, inference or network beyond an optional loopback health GET.
// The mode is an argv fixture control, never the prompt (read from stdin).
import http from "node:http";
import { spawn } from "node:child_process";

const [mode, ...args] = process.argv.slice(2);
let input = "";
for await (const chunk of process.stdin) input += chunk;
const secret = "fake-secret-token";
const answer = { headline: "Fixture window", description: "You asked for a fixture description. It is complete." };
const result = (extra = {}) => ({
  type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1,
  result: JSON.stringify(answer), session_id: "00000000-0000-4000-8000-000000000001", total_cost_usd: 0, ...extra,
});
function print(value, code = 0) {
  process.stdout.write(JSON.stringify(value));
  process.exitCode = code;
}
// Descendants carry HOME (the runtime dir) in argv so a probe sweep finds them.
function descendant(stdio) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", process.env.HOME], { stdio });
  process.stderr.write(`fixture-descendant:${child.pid}\n`);
  child.unref();
}

if (!input.trim() || args[0] !== "-p") print(result({ is_error: true, result: "fixture: no stdin prompt" }), 1);
else if (mode === "ok") print(result());
else if (mode === "resolved-model") print(result({ modelUsage: { "claude-sonnet-fixture-1": { inputTokens: 1, outputTokens: 1 } } }));
else if (mode === "fenced") print(result({ result: `\`\`\`json\n${JSON.stringify(answer, null, 2)}\n\`\`\`` }));
else if (mode === "structured") print(result({ result: "Done.", structured_output: answer }));
else if (mode === "verbose") print([{ type: "system", subtype: "init" }, { type: "assistant", message: {} }, result()]);
else if (mode === "health") {
  http.get(`${process.env.ANTHROPIC_BASE_URL}/health`, (response) => {
    response.resume();
    print(result({ result: JSON.stringify({ ...answer, health: response.statusCode }) }));
  }).on("error", () => print(result({ is_error: true, result: `API Error: Connection error. ${secret}` }), 1));
} else if (mode === "prose") print(result({ result: `Here it is: ${JSON.stringify(answer)}` }));
else if (mode === "array") print(result({ result: "[\"headline\", \"description\"]" }));
else if (mode === "empty") print(result({ result: undefined }));
else if (mode === "subtype") print(result({ subtype: "error_max_turns", errors: [secret] }));
else if (mode === "is-error") print(result({ is_error: true, result: `The model declined: ${secret}` }), 1);
else if (mode === "api-error") print(result({ is_error: true, result: `API Error: 500 {"type":"error","error":{"type":"api_error","message":"${secret}"}}` }), 1);
else if (mode === "no-account") print(result({ is_error: true, result: `API Error: 503 {"type":"error","error":{"type":"api_error","message":"No authenticated Claude account is available"}} ${secret}` }), 1);
else if (mode === "limits") print(result({ is_error: true, result: `Claude AI usage limit reached|1780000000 ${secret}` }), 1);
else if (mode === "status-429") print(result({ is_error: true, api_error_status: 429, terminal_reason: "api_error", result: `Overloaded ${secret}` }), 1);
else if (mode === "terminal-api") print(result({ is_error: true, api_error_status: 500, terminal_reason: "api_error", result: `Internal ${secret}` }), 1);
else if (mode === "crash") { process.stderr.write(`Error: ${secret}\n`); process.exitCode = 2; }
else if (mode === "crash-limits") { process.stderr.write(`API Error: 429 rate_limit_error ${secret}\n`); process.exitCode = 1; }
else if (mode === "garbage") process.stdout.write(`not json ${secret}`);
else if (mode === "flood") process.stdout.write("x".repeat(200_000));
else if (mode === "orphan") { descendant("inherit"); print(result()); }
else if (mode === "hang" || mode === "descendant") {
  if (mode === "descendant") descendant("ignore");
  setInterval(() => {}, 1000);
} else print(result({ is_error: true, result: `fixture: unknown mode ${mode}` }), 1);
