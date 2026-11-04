// Unit probe for linear-reactions.js: the read-before-write reaction change, the
// stale-while-revalidate workspace-emoji names and the authenticated emoji image
// fetch, each against an injected fake (a fake `graphql` with linearGraphql's
// signature, a fake `fetchImpl`, an injected clock). Pure: no network, no server.
// The linear plugin's probes.unit, so `npm test` runs it. The HTTP route and the browser are
// covered by probe-linear-inbox (seam e2e) and probe-linear-reactions-browser.
import { ReadableStream } from "node:stream/web";
import {
  changeLinearReaction,
  createLinearEmojiNames,
  fetchLinearEmojiImage,
} from "../server/linear-reactions.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

const VIEWER = "viewer-1";

// A fake Linear: one issue (current id NEW-1, previously OLD-1) with a comment,
// another issue with its own comment. Records every call with its options.
function fakeLinear({ issueReactions = [], commentReactions = [], failWrites = "", throwOn = "" } = {}) {
  const issues = {
    "uuid-1": { id: "uuid-1", identifier: "NEW-1", previous: ["OLD-1"], reactions: [...issueReactions] },
    "uuid-2": { id: "uuid-2", identifier: "OTHER-2", previous: [], reactions: [] },
  };
  const comments = {
    "c-1": { id: "c-1", issueId: "uuid-1", reactions: [...commentReactions] },
    "c-2": { id: "c-2", issueId: "uuid-2", reactions: [] },
  };
  const calls = [];
  const findIssue = (id) =>
    Object.values(issues).find((issue) => issue.id === id || issue.identifier === id || issue.previous.includes(id));
  const notFound = (kind) => ({
    ok: false,
    status: 200,
    payload: { data: null, errors: [{ message: `Entity not found: ${kind}`, extensions: { code: "INPUT_ERROR" } }] },
    error: `Entity not found: ${kind}`,
  });
  const ok = (data) => ({ ok: true, status: 200, payload: { data }, error: "" });
  async function graphql(query, variables, opts = {}) {
    const operation = /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1] || "";
    calls.push({ operation, variables, opts });
    if (throwOn && operation === throwOn) throw new Error("The operation was aborted due to timeout");
    if (operation === "ReportViewerIssueReactions") {
      const issue = findIssue(variables.id);
      if (!issue) return notFound("Issue");
      return ok({ viewer: { id: VIEWER }, issue: { id: issue.id, identifier: issue.identifier, reactions: [...issue.reactions] } });
    }
    if (operation === "ReportViewerCommentReactions") {
      const issue = findIssue(variables.issueId);
      if (!issue) return notFound("Issue");
      const comment = comments[variables.id];
      if (!comment) return notFound("Comment");
      return ok({
        viewer: { id: VIEWER },
        issue: { id: issue.id },
        comment: { id: comment.id, issue: { id: comment.issueId }, reactions: [...comment.reactions] },
      });
    }
    if (failWrites) return { ok: false, status: 200, payload: { errors: [{ message: failWrites }] }, error: failWrites };
    if (operation === "ReportViewerReactionCreate") {
      const { input } = variables;
      const holder = input.commentId ? comments[input.commentId] : issues[input.issueId];
      const reaction = { id: input.id, emoji: input.emoji, user: { id: VIEWER, name: "Me" } };
      holder.reactions.push(reaction);
      return ok({ reactionCreate: { success: true, reaction } });
    }
    if (operation === "ReportViewerReactionDelete") {
      for (const holder of [...Object.values(issues), ...Object.values(comments)]) {
        const index = holder.reactions.findIndex((row) => row.id === variables.id);
        if (index >= 0) {
          holder.reactions.splice(index, 1);
          return ok({ reactionDelete: { success: true } });
        }
      }
      return notFound("Reaction");
    }
    return { ok: false, status: 400, payload: null, error: "unknown operation" };
  }
  return { graphql, calls, issues, comments };
}

const writes = (calls) => calls.filter((call) => /Create|Delete/.test(call.operation));
const mine = (emoji) => ({ id: `mine-${emoji}`, emoji, user: { id: VIEWER, name: "Me" } });
const theirs = (emoji, who = "u-bea") => ({ id: `${who}-${emoji}`, emoji, user: { id: who, name: who } });

async function rejection(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

async function main() {
  // --- changeLinearReaction ---------------------------------------------------
  {
    const linear = fakeLinear();
    const result = await changeLinearReaction(
      { identifier: "NEW-1", commentId: "c-1", emoji: "eyes", action: "add" },
      { graphql: linear.graphql, newId: () => "minted-1" },
    );
    const [read, create] = linear.calls;
    check(
      "add reads the comment with its issue, then creates once on the comment",
      read.operation === "ReportViewerCommentReactions" &&
        read.variables.id === "c-1" && read.variables.issueId === "NEW-1" &&
        create?.operation === "ReportViewerReactionCreate" && linear.calls.length === 2,
      JSON.stringify(linear.calls.map((call) => call.operation)),
    );
    check(
      "the create is unretried and carries a server-minted id on the comment only",
      create.opts.resilient === false &&
        create.variables.input.id === "minted-1" &&
        create.variables.input.commentId === "c-1" && !("issueId" in create.variables.input),
      JSON.stringify(create),
    );
    check(
      "the answer is the target's rows after the write, relative to the viewer",
      result.viewerId === VIEWER && result.rows.map((row) => row.id).join(",") === "minted-1",
    );
  }
  {
    const linear = fakeLinear({ commentReactions: [mine("eyes"), theirs("eyes")] });
    await changeLinearReaction(
      { identifier: "NEW-1", commentId: "c-1", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    );
    check("add when you already reacted writes nothing", writes(linear.calls).length === 0);
  }
  {
    const linear = fakeLinear({ commentReactions: [theirs("eyes"), mine("eyes"), mine("tada")] });
    const result = await changeLinearReaction(
      { identifier: "NEW-1", commentId: "c-1", emoji: "eyes", action: "remove" },
      { graphql: linear.graphql },
    );
    const deletes = writes(linear.calls);
    check(
      "remove deletes only your own reaction with that emoji, unretried",
      deletes.length === 1 &&
        deletes[0].variables.id === "mine-eyes" && deletes[0].opts.resilient === false &&
        result.rows.map((row) => row.id).join(",") === "u-bea-eyes,mine-tada",
      JSON.stringify({ deletes, rows: result.rows }),
    );
  }
  {
    const linear = fakeLinear({ issueReactions: [theirs("eyes")] });
    await changeLinearReaction(
      { identifier: "NEW-1", emoji: "eyes", action: "remove" },
      { graphql: linear.graphql },
    );
    check("remove when only a teammate reacted writes nothing", writes(linear.calls).length === 0);
  }
  {
    const linear = fakeLinear();
    await changeLinearReaction({ identifier: "NEW-1", emoji: "tada", action: "add" }, { graphql: linear.graphql });
    const create = writes(linear.calls)[0];
    check(
      "an issue reaction reads the issue and creates by its UUID",
      linear.calls[0].operation === "ReportViewerIssueReactions" &&
        create?.variables.input.issueId === "uuid-1" && !("commentId" in create.variables.input),
    );
  }
  {
    const linear = fakeLinear();
    const result = await changeLinearReaction(
      { identifier: "OLD-1", commentId: "c-1", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    );
    check(
      "a ticket opened by a previous identifier still reacts to its comments (UUID match)",
      result.rows.length === 1 && writes(linear.calls).length === 1,
    );
  }
  {
    const linear = fakeLinear();
    const error = await rejection(changeLinearReaction(
      { identifier: "NEW-1", commentId: "c-2", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    ));
    check(
      "a comment on another issue is a 404 comment_not_found and writes nothing",
      error?.status === 404 && error.code === "comment_not_found" && /isn't on NEW-1/.test(error.message) &&
        writes(linear.calls).length === 0,
      `${error?.code} ${error?.message}`,
    );
  }
  {
    const linear = fakeLinear();
    const gone = await rejection(changeLinearReaction(
      { identifier: "NEW-1", commentId: "c-404", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    ));
    const noIssue = await rejection(changeLinearReaction(
      { identifier: "NOPE-1", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    ));
    check(
      "a missing comment or issue (Linear's 'Entity not found') is a 404 in our words (comment_not_found, issue_not_found)",
      gone?.status === 404 && noIssue?.status === 404 && gone.code === "comment_not_found" && noIssue.code === "issue_not_found" &&
        !/Entity not found/.test(`${gone.message} ${noIssue.message}`),
      `${gone?.status} ${gone?.code} ${gone?.message} / ${noIssue?.status} ${noIssue?.code} ${noIssue?.message}`,
    );
  }
  {
    const linear = fakeLinear({ failWrites: "Linear is down" });
    const error = await rejection(changeLinearReaction(
      { identifier: "NEW-1", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    ));
    check("a refused write is a 502 upstream_error carrying Linear's error",
      error?.status === 502 && error.code === "upstream_error" && error.message === "Linear is down", `${error?.code} ${error?.message}`);
  }
  {
    const linear = fakeLinear({ throwOn: "ReportViewerReactionCreate" });
    const error = await rejection(changeLinearReaction(
      { identifier: "NEW-1", emoji: "eyes", action: "add" },
      { graphql: linear.graphql },
    ));
    const readThrow = fakeLinear({ throwOn: "ReportViewerIssueReactions" });
    const readError = await rejection(changeLinearReaction(
      { identifier: "NEW-1", emoji: "eyes", action: "add" },
      { graphql: readThrow.graphql },
    ));
    check(
      "a transport failure is a 502 upstream_unreachable (a timed-out write says it may have landed), never retried",
      error?.status === 502 && error.code === "upstream_unreachable" && /may still have landed/.test(error.message) &&
        writes(linear.calls).length === 1 && readError?.status === 502 && readError.code === "upstream_unreachable",
      `${error?.code} ${error?.message} / ${readError?.code} ${readError?.message}`,
    );
  }

  // --- createLinearEmojiNames (stale-while-revalidate) -------------------------
  {
    let clock = 1_000;
    const reads = [];
    let answer = { ok: true, nodes: [{ name: "party", url: "https://uploads.linear.app/a" }, { name: "bad name", url: "x" }] };
    let release = null;
    const names = createLinearEmojiNames({
      read: () => {
        reads.push(clock);
        if (!release) return Promise.resolve(answer);
        return new Promise((resolve) => {
          const go = release;
          release = null;
          go(() => resolve(answer));
        });
      },
      isName: (name) => /^[a-z0-9_+:-]+$/i.test(name),
      now: () => clock,
      ttlMs: 600,
      retryTtlMs: 60,
      coldWaitMs: 30,
    });
    let first = await names.current();
    check(
      "a cold cache waits for the first read and keeps only valid names",
      first.fresh === true && [...first.names.keys()].join(",") === "party" && reads.length === 1,
    );
    first = await names.current();
    check("a fresh cache does not read again", reads.length === 1);

    clock += 700;
    let resolveRead = null;
    release = (resolveFn) => {
      resolveRead = resolveFn;
    };
    answer = { ok: true, nodes: [{ name: "party", url: "https://uploads.linear.app/b" }] };
    const started = Date.now();
    const stale = await names.current();
    check(
      "an expired list answers at once with the stale names while it refreshes",
      Date.now() - started < 20 && stale.names.get("party") === "https://uploads.linear.app/a" && reads.length === 2,
    );
    const joined = names.current();
    check("a refresh in flight is shared, not repeated", reads.length === 2);
    resolveRead();
    await joined;
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(
      "the refreshed list replaces the stale one",
      names.names().get("party") === "https://uploads.linear.app/b",
    );

    clock += 700;
    answer = { ok: false, nodes: [] };
    await names.current();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const failed = await names.current();
    check(
      "a failed read keeps the last good list, marks it not fresh, and retries after retryTtl",
      failed.fresh === false && failed.names.get("party") === "https://uploads.linear.app/b" && reads.length === 3,
    );
    clock += 61;
    answer = { ok: true, nodes: [{ name: "party", url: "https://uploads.linear.app/c" }] };
    await names.current();
    await new Promise((resolve) => setTimeout(resolve, 0));
    check("the retry runs after retryTtl and heals the list", reads.length === 4 && (await names.current()).fresh === true);
  }
  {
    let clock = 0;
    const names = createLinearEmojiNames({
      read: () => new Promise(() => {}),
      now: () => clock,
      coldWaitMs: 40,
    });
    const started = Date.now();
    const cold = await names.current();
    const waited = Date.now() - started;
    check(
      "a cold read that stalls holds the caller only coldWaitMs, then answers empty and not fresh",
      waited >= 30 && waited < 400 && cold.names.size === 0 && cold.fresh === false,
      `${waited}ms`,
    );
    clock += 10;
    const quick = Date.now();
    await names.current();
    check("while that read still hangs, later callers do not wait again", Date.now() - quick < 400);
  }
  {
    let resolveRead = null;
    const names = createLinearEmojiNames({
      read: () => new Promise((resolve) => {
        resolveRead = resolve;
      }),
      coldWaitMs: 0,
    });
    await names.current();
    names.reset();
    resolveRead({ ok: true, nodes: [{ name: "late", url: "https://uploads.linear.app/late" }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    check("a read that lands after reset() is dropped", !names.names().has("late"));
  }

  // --- fetchLinearEmojiImage ---------------------------------------------------
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
  const fetches = [];
  const respond = (body, { status = 200, headers = {} } = {}) => async (url, init) => {
    fetches.push({ url, init });
    return new Response(body, { status, headers });
  };
  {
    const image = await fetchLinearEmojiImage("https://uploads.linear.app/x/parrot.png", {
      token: "key-1",
      fetchImpl: respond(PNG, { headers: { "content-type": "image/png" } }),
    });
    const call = fetches.at(-1);
    check(
      "an uploads.linear.app PNG is fetched with the key, redirects off, and returned",
      image?.type === "image/png" && image.bytes.equals(PNG) &&
        call.init.headers.Authorization === "key-1" && call.init.redirect === "manual",
    );
  }
  for (const [label, url] of [
    ["http", "http://uploads.linear.app/x.png"],
    ["another host", "https://evil.example/x.png"],
    ["a lookalike host", "https://uploads.linear.app.evil.example/x.png"],
    ["a non-default port", "https://uploads.linear.app:8443/x.png"],
    ["credentials in the URL", "https://user:pass@uploads.linear.app/x.png"],
    ["a non-URL", "not a url"],
  ]) {
    const before = fetches.length;
    const image = await fetchLinearEmojiImage(url, {
      token: "key-1",
      fetchImpl: respond(PNG, { headers: { "content-type": "image/png" } }),
    });
    check(`${label} is never fetched`, image === null && fetches.length === before);
  }
  {
    const before = fetches.length;
    const image = await fetchLinearEmojiImage("https://uploads.linear.app/x.png", {
      token: "",
      fetchImpl: respond(PNG, { headers: { "content-type": "image/png" } }),
    });
    check("without a key nothing is fetched", image === null && fetches.length === before);
  }
  check(
    "a redirect is refused, not followed",
    (await fetchLinearEmojiImage("https://uploads.linear.app/x.png", {
      token: "k",
      fetchImpl: respond(null, { status: 302, headers: { location: "https://evil.example/x.png" } }),
    })) === null,
  );
  check(
    "an SVG (or any non-raster type) is refused",
    (await fetchLinearEmojiImage("https://uploads.linear.app/x.svg", {
      token: "k",
      fetchImpl: respond("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
    })) === null,
  );
  {
    // A declared length over the cap is refused before the body is read.
    let pulled = 0;
    let canceled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(8));
        if (pulled > 50) controller.close();
      },
      cancel() {
        canceled = true;
      },
    });
    const image = await fetchLinearEmojiImage("https://uploads.linear.app/x.png", {
      token: "k",
      maxBytes: 16,
      fetchImpl: async () =>
        new Response(body, { headers: { "content-type": "image/png", "content-length": "1000" } }),
    });
    check(
      "a declared length over the cap is refused without reading the body",
      image === null && canceled && pulled <= 1,
      `pulled ${pulled}, canceled ${canceled}`,
    );
  }
  {
    // An undeclared length streams in chunks; reading stops past the cap.
    let pulled = 0;
    let canceled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(8));
        if (pulled > 50) controller.close();
      },
      cancel() {
        canceled = true;
      },
    });
    const image = await fetchLinearEmojiImage("https://uploads.linear.app/x.png", {
      token: "k",
      maxBytes: 20,
      fetchImpl: async () => new Response(body, { headers: { "content-type": "image/png" } }),
    });
    check(
      "an undeclared body over the cap is cut off while streaming",
      image === null && canceled && pulled < 10,
      `pulled ${pulled}, canceled ${canceled}`,
    );
  }
  check(
    "an empty body is refused",
    (await fetchLinearEmojiImage("https://uploads.linear.app/x.png", {
      token: "k",
      fetchImpl: respond(new Uint8Array(0), { headers: { "content-type": "image/png" } }),
    })) === null,
  );
}

// The module's cold-wait timer is unref'd (the server always has a listener);
// hold the loop open here so a waiting check can finish.
const keepAlive = setInterval(() => {}, 1000);
try {
  await main();
} finally {
  clearInterval(keepAlive);
}
finish("probe-linear-reactions");
