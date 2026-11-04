// A probe server for node:test suites (phase 5 increment 5.5): probe-lib's
// bootProbeServer (an isolated state dir, MODE=probe, every teardown rule:
// reaped on exit, `pkill -f` its dir) with the API token enforced, plus raw
// HTTP and upgrade requests that may set any header (Host, Origin,
// Sec-Fetch-Site: fetch would refuse or rewrite them).
//
//   const server = await bootTestServer({ env });   // in before()
//   await server.shutdown();                        // in after()
//   await server.request("POST", "/api/x", { json: {...} })  // token sent
//   await server.request("GET", "/api/x", { token: false, headers: {...} })
//   await server.upgrade("/api/events/socket", { headers: {...} })
//
// request() answers {status, headers, text, json}; upgrade() answers
// {status} (101 when the server took the socket, then closed) or {status:
// 0, error} when it was destroyed without an answer. Nothing here imports the
// server's modules.
import http from "node:http";
import { bootProbeServer, stateTokenHeaders } from "../../scripts/probe-lib.mjs";

export const FOREIGN_ORIGIN = "http://evil.example";

export async function bootTestServer({ env = {}, ...options } = {}) {
  const harness = await bootProbeServer({ env: { SCRIPTORIUM_API_AUTH: "enforce", ...env }, ...options });
  const port = Number(harness.port);
  const host = `127.0.0.1:${port}`;
  const tokenHeaders = () => stateTokenHeaders(harness.stateDir);

  function request(method, routePath, { headers = {}, json, body, token = true, timeoutMs = 15_000 } = {}) {
    const sent = { host, ...(token ? tokenHeaders() : {}), ...headers };
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      sent["content-type"] ??= "application/json";
    }
    if (payload !== undefined) sent["content-length"] = Buffer.byteLength(payload);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: routePath, headers: sent, agent: false, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json: parsed });
        });
      });
      req.on("timeout", () => req.destroy(new Error(`${method} ${routePath}: no answer in ${timeoutMs} ms`)));
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  function upgrade(routePath, { headers = {}, token = true, timeoutMs = 10_000 } = {}) {
    const sent = {
      host, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
      "sec-websocket-key": Buffer.from("scriptorium-5.5!").toString("base64"),
      ...(token ? tokenHeaders() : {}), ...headers,
    };
    return new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path: routePath, headers: sent, agent: false, timeout: timeoutMs });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode });
      });
      req.on("response", (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", (error) => resolve({ status: 0, error: error.message }));
      req.end();
    });
  }

  return {
    harness,
    port,
    host,
    stateDir: harness.stateDir,
    tokenHeaders,
    request,
    upgrade,
    shutdown: () => harness.shutdown(),
  };
}

// An envelope refusal (phase 4's HTTP kit): {ok: false, code, error}.
export function isEnvelope(json) {
  return Boolean(json) && json.ok === false && typeof json.code === "string" && json.code !== "" && typeof json.error === "string" && json.error !== "";
}
