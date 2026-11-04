// Unit probe for http-resilient.js: the resilient-fetch primitive. No external
// network — a local http.createServer. In probe-unit.sh, so `npm test` runs it.
import http from "node:http";
import { fetchResilient, readResilientJson } from "../http-resilient.js";
import { check, finish, sleep } from "./probe-lib.mjs";

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    });
  });
}

async function main() {
  // --- T1: a single transport stall is ridden through by the one retry ------
  {
    let requests = 0;
    const { server, url } = await listen((req, res) => {
      requests += 1;
      // Stall the first attempt past the timeout (never respond); the abort
      // tears that socket down and the retry issues a fresh request.
      if (requests === 1) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, attempt: requests }));
    });
    try {
      const response = await fetchResilient(url, {}, { timeoutMs: 200, retries: 1, retryDelayMs: 20 });
      const body = await readResilientJson(response);
      check(
        "a single transport stall is ridden through by the retry",
        response.ok && body.ok === true && requests === 2,
        `requests=${requests}`,
      );
    } finally {
      server.close();
    }
  }

  // --- T2: an aborted init.signal throws WITHOUT retrying -------------------
  {
    let requests = 0;
    const { server, url } = await listen(() => {
      requests += 1;
      // hang forever — only the caller's abort ends it.
    });
    try {
      const controller = new AbortController();
      const pending = fetchResilient(
        url,
        { signal: controller.signal },
        { timeoutMs: 5000, retries: 1, retryDelayMs: 20 },
      );
      await sleep(60);
      controller.abort();
      let threw = false;
      try {
        await pending;
      } catch {
        threw = true;
      }
      // Give a (wrongful) retry a chance to land a second request.
      await sleep(120);
      check(
        "an aborted init.signal throws without retrying",
        threw && requests === 1,
        `threw=${threw} requests=${requests}`,
      );
    } finally {
      server.close();
    }
  }

  // --- T3: an HTTP 500 comes back as a Response, not a throw ----------------
  {
    const { server, url } = await listen((req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "nope" }));
    });
    try {
      let threw = false;
      let response = null;
      try {
        response = await fetchResilient(url, {}, { timeoutMs: 500, retries: 1 });
      } catch {
        threw = true;
      }
      const body = response ? await readResilientJson(response) : null;
      check(
        "an HTTP 500 returns as a Response (not thrown)",
        !threw && response?.status === 500 && response?.ok === false && body?.error === "nope",
      );
    } finally {
      server.close();
    }
  }

  // --- T4: the disposer is a non-enumerable fn readResilientJson fires ------
  {
    const { server, url } = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      const response = await fetchResilient(url, {}, { timeoutMs: 500, retries: 0 });
      const descriptor = Object.getOwnPropertyDescriptor(response, "disposeResilientAbort");
      const nonEnumerableFn =
        typeof response.disposeResilientAbort === "function" &&
        descriptor &&
        descriptor.enumerable === false;
      // Spy: readResilientJson must invoke the disposer (which clears the timer)
      // exactly on body consumption.
      let disposed = 0;
      const real = response.disposeResilientAbort;
      Object.defineProperty(response, "disposeResilientAbort", {
        configurable: true,
        enumerable: false,
        value: () => {
          disposed += 1;
          real();
        },
      });
      const body = await readResilientJson(response);
      // Idempotent: calling it again is a harmless no-op.
      response.disposeResilientAbort();
      check("the resilient disposer is a non-enumerable function", Boolean(nonEnumerableFn));
      check(
        "readResilientJson parses the body and fires the disposer",
        body.ok === true && disposed >= 1,
        `disposed=${disposed}`,
      );
    } finally {
      server.close();
    }
  }

  finish("http-resilient");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
