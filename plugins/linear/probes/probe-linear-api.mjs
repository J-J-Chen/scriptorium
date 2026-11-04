// Unit probe for linear-api.js: the single Linear GraphQL transport. Pure — a
// mock fetchImpl on the raw (resilient:false) path, no network, no server. The
// linear plugin's probes.unit, so `npm test` runs it. The resilient
// (read) path is fetchResilient, covered by probe-http-resilient + the Linear
// plan/inbox e2e probes (here only its url, through a stubbed global fetch).
import { LINEAR_GRAPHQL_URL, linearToken, linearGraphql } from "../server/linear-api.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

const jsonResponse = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { "content-type": "application/json" },
  });

async function main() {
  check("LINEAR_GRAPHQL_URL is the canonical endpoint", LINEAR_GRAPHQL_URL === "https://api.linear.app/graphql");

  // --- linearToken: LINEAR_API_KEY wins, LINEAR_API_TOKEN is the fallback ----
  check("linearToken reads LINEAR_API_KEY", linearToken({ LINEAR_API_KEY: "k" }) === "k");
  check("linearToken falls back to LINEAR_API_TOKEN", linearToken({ LINEAR_API_TOKEN: "t" }) === "t");
  check(
    "linearToken prefers LINEAR_API_KEY over LINEAR_API_TOKEN",
    linearToken({ LINEAR_API_KEY: "k", LINEAR_API_TOKEN: "t" }) === "k",
  );
  check("linearToken with neither is undefined", linearToken({}) === undefined);

  // --- ok payload -----------------------------------------------------------
  {
    let calls = 0;
    const fetchImpl = () => {
      calls += 1;
      return jsonResponse({ data: { issue: { identifier: "OPS-1" } } });
    };
    const result = await linearGraphql("query {}", { id: "OPS-1" }, {
      resilient: false,
      token: "k",
      fetchImpl,
    });
    check(
      "ok payload → { ok:true, status:200, payload, error:'' }",
      result.ok === true &&
        result.status === 200 &&
        result.payload?.data?.issue?.identifier === "OPS-1" &&
        result.error === "" &&
        calls === 1,
    );
  }

  // --- GraphQL errors[] → ok:false with the message -------------------------
  {
    const fetchImpl = () => jsonResponse({ errors: [{ message: "entity not found" }] });
    const result = await linearGraphql("query {}", {}, { resilient: false, token: "k", fetchImpl });
    check(
      "GraphQL errors[] → ok:false carrying the first message",
      result.ok === false && result.error === "entity not found",
    );
  }

  // --- HTTP 502 → the shared "Linear returned <status> <statusText>" string --
  {
    const fetchImpl = () => jsonResponse({}, { status: 502, statusText: "Bad Gateway" });
    const result = await linearGraphql("query {}", {}, { resilient: false, token: "k", fetchImpl });
    check(
      "HTTP 502 → ok:false with the 'Linear returned 502 Bad Gateway' string",
      result.ok === false && result.status === 502 && result.error === "Linear returned 502 Bad Gateway",
      result.error,
    );
  }

  // --- no token → { ok:false, error:"not configured" } WITHOUT a fetch ------
  {
    let calls = 0;
    const fetchImpl = () => {
      calls += 1;
      return jsonResponse({ data: {} });
    };
    const result = await linearGraphql("query {}", {}, { resilient: false, token: "", fetchImpl });
    check(
      "no token → { ok:false, error:'not configured' } and never fetches",
      result.ok === false && result.error === "not configured" && result.payload === null && calls === 0,
    );
  }

  // --- opts.url (2.6b: server.js fills the SCRIPTORIUM_LINEAR_API_URL seam) --
  // Both paths: the raw one through fetchImpl, the resilient one through the
  // global fetch, stubbed here and put back.
  {
    const seen = [];
    const fetchImpl = (url) => {
      seen.push(String(url));
      return jsonResponse({ data: {} });
    };
    await linearGraphql("query {}", {}, { resilient: false, token: "k", fetchImpl });
    await linearGraphql("query {}", {}, { resilient: false, token: "k", fetchImpl, url: "http://127.0.0.1:9/graphql" });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      seen.push(String(url));
      return jsonResponse({ data: {} });
    };
    try {
      await linearGraphql("query {}", {}, { token: "k" });
      await linearGraphql("query {}", {}, { token: "k", url: "http://127.0.0.1:9/graphql" });
    } finally {
      globalThis.fetch = realFetch;
    }
    check(
      "opts.url: the default is LINEAR_GRAPHQL_URL and a given url is used, on both the raw and the resilient path",
      seen.join(" ") === [LINEAR_GRAPHQL_URL, "http://127.0.0.1:9/graphql", LINEAR_GRAPHQL_URL, "http://127.0.0.1:9/graphql"].join(" "),
      seen.join(" "),
    );
  }

  // --- resilient:false never retries (the mutation double-post guard) --------
  {
    let calls = 0;
    const abortingFetch = () => {
      calls += 1;
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      throw err;
    };
    let threw = false;
    try {
      await linearGraphql(
        "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
        { input: { issueId: "OPS-1", body: "hi" } },
        { resilient: false, token: "k", fetchImpl: abortingFetch },
      );
    } catch {
      threw = true;
    }
    check(
      "resilient:false throws on a transport abort WITHOUT retrying (called once)",
      threw && calls === 1,
      `calls=${calls}`,
    );
  }

  finish("linear-api");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
