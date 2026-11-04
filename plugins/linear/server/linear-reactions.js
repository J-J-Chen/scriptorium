// linear-reactions.js — the server half of emoji reactions on Linear tickets and
// their comments (Plan + Inbox): the reaction GraphQL documents, the
// read-before-write change, the workspace-emoji name list and the authenticated
// fetch of a workspace emoji image. Linear is injected (`graphql` has
// linear-api.js's linearGraphql signature, `fetchImpl` is fetch), so the probe
// runs exactly this code against fakes and the server's test seam swaps only
// the transport. Node built-ins only.
import { randomUUID } from "node:crypto";

export const LINEAR_REACTION_FIELDS =
  "reactions { id emoji createdAt user { id name } externalUser { name } }";

export const LINEAR_EMOJIS_QUERY = `
  query ReportViewerEmojis($first: Int!) {
    emojis(first: $first) { nodes { name url } }
  }
`;

const ISSUE_REACTIONS_QUERY = `
  query ReportViewerIssueReactions($id: String!) {
    viewer { id }
    issue(id: $id) { id identifier ${LINEAR_REACTION_FIELDS} }
  }
`;

// issue(id:) also resolves an issue's previous identifiers (a ticket link
// written before the issue moved teams), while a comment reports only its
// issue's current one, so a comment's membership is checked by issue UUID.
const COMMENT_REACTIONS_QUERY = `
  query ReportViewerCommentReactions($id: String!, $issueId: String!) {
    viewer { id }
    issue(id: $issueId) { id }
    comment(id: $id) { id issue { id } ${LINEAR_REACTION_FIELDS} }
  }
`;

const REACTION_CREATE = `
  mutation ReportViewerReactionCreate($input: ReactionCreateInput!) {
    reactionCreate(input: $input) {
      success
      reaction { id emoji createdAt user { id name } externalUser { name } }
    }
  }
`;

const REACTION_DELETE = `
  mutation ReportViewerReactionDelete($id: String!) {
    reactionDelete(id: $id) { success }
  }
`;

// `code` is the route's envelope code (4.5b): issue_not_found |
// comment_not_found (404), upstream_error (502: Linear refused) or
// upstream_unreachable (502: no answer).
export function linearReactionError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

// issue(id:) and comment(id:) are non-null in Linear's schema, so a missing
// target arrives as a GraphQL error ("Entity not found: Comment"), never null.
function linearNotFound(result) {
  return (result?.payload?.errors || []).some(
    (error) =>
      error?.extensions?.code === "INPUT_ERROR" ||
      /^Entity not found/i.test(String(error?.message || "")),
  );
}

// A transport failure throws out of linearGraphql; answer it as a bad gateway
// rather than letting the route call it a bad request.
async function callLinear(graphql, query, variables, opts, failure) {
  try {
    return await graphql(query, variables, opts);
  } catch (error) {
    throw linearReactionError(`${failure} (${error?.message || "no answer"}).`, 502, "upstream_unreachable");
  }
}

// Add or remove YOUR reaction on a ticket (`identifier`) or one of its comments.
// The target is read first, so add is a no-op when you already reacted with
// that emoji and remove deletes only your own reaction ids, found here rather
// than trusted from the browser. Both writes go out with resilient:false: a
// timed-out write is never re-issued, and the create's id is minted here, so a
// write that did land cannot be doubled either. Returns the target's raw
// reaction rows after the write, plus the viewer id they are relative to.
export async function changeLinearReaction(
  { identifier, commentId = "", emoji, action },
  { graphql, newId = randomUUID, timeoutMs = 12000 } = {},
) {
  const read = await callLinear(
    graphql,
    commentId ? COMMENT_REACTIONS_QUERY : ISSUE_REACTIONS_QUERY,
    commentId ? { id: commentId, issueId: identifier } : { id: identifier },
    { timeoutMs },
    "Couldn't read the reactions from Linear",
  );
  const missing = () =>
    linearReactionError(
      commentId ? `Linear has no such comment on ${identifier}.` : `Linear has no issue ${identifier}.`,
      404,
      commentId ? "comment_not_found" : "issue_not_found",
    );
  if (!read.ok) {
    if (linearNotFound(read)) throw missing();
    throw linearReactionError(read.error || "Couldn't read the reactions from Linear.", 502, "upstream_error");
  }
  const data = read.payload?.data || {};
  const viewerId = data.viewer?.id || "";
  const target = commentId ? data.comment : data.issue;
  if (!viewerId || !target?.id) throw missing();
  if (commentId && (!data.issue?.id || target.issue?.id !== data.issue.id)) {
    throw linearReactionError(`That comment isn't on ${identifier}.`, 404, "comment_not_found");
  }
  let rows = Array.isArray(target.reactions) ? target.reactions : [];
  const own = rows.filter((row) => row?.user?.id === viewerId && row?.emoji === emoji);
  if (action === "add" && !own.length) {
    const input = { id: newId(), emoji };
    if (commentId) input.commentId = target.id;
    else input.issueId = target.id;
    const created = await callLinear(
      graphql,
      REACTION_CREATE,
      { input },
      { resilient: false, timeoutMs },
      "Linear didn't answer the reaction, so it may still have landed",
    );
    const payload = created.payload?.data?.reactionCreate;
    if (!created.ok || !payload?.success) {
      throw linearReactionError(created.error || "Linear did not accept that reaction.", 502, "upstream_error");
    }
    rows = [...rows, payload.reaction || { id: input.id, emoji, user: { id: viewerId, name: "You" } }];
  }
  if (action === "remove") {
    for (const row of own) {
      const deleted = await callLinear(
        graphql,
        REACTION_DELETE,
        { id: row.id },
        { resilient: false, timeoutMs },
        "Linear didn't answer the removal, so it may still have landed",
      );
      if (!deleted.ok || !deleted.payload?.data?.reactionDelete?.success) {
        throw linearReactionError(deleted.error || "Linear did not remove that reaction.", 502, "upstream_error");
      }
      rows = rows.filter((candidate) => candidate !== row);
    }
  }
  return { viewerId, rows };
}

// The workspace emoji (name → upstream image URL), stale-while-revalidate:
// `current()` answers with what is known and refreshes an expired list in the
// background, so a stalled read never holds a ticket. Only a cold cache (never
// read) waits, and at most `waitMs`. A failed read keeps the last good list and
// is retried after `retryTtlMs`; `fresh` says whether the last read succeeded.
export function createLinearEmojiNames({
  read,
  isName = () => true,
  now = Date.now,
  ttlMs = 10 * 60_000,
  retryTtlMs = 60_000,
  coldWaitMs = 1000,
} = {}) {
  let state = { at: 0, ttl: 0, names: new Map(), fresh: false };
  let inflight = null;
  let generation = 0;

  function refresh() {
    if (inflight) return inflight;
    const gen = generation;
    const current = (async () => {
      let result;
      try {
        result = await read();
      } catch {
        result = { ok: false, nodes: [] };
      }
      if (gen !== generation) return;
      if (!result?.ok) {
        state = { ...state, at: now(), ttl: retryTtlMs, fresh: false };
        return;
      }
      const names = new Map();
      for (const node of result.nodes || []) {
        const name = typeof node?.name === "string" ? node.name.trim() : "";
        const url = typeof node?.url === "string" ? node.url.trim() : "";
        if (isName(name) && url && !names.has(name)) names.set(name, url);
      }
      state = { at: now(), ttl: ttlMs, names, fresh: true };
    })();
    inflight = current;
    current.finally(() => {
      if (inflight === current) inflight = null;
    });
    return current;
  }

  async function current({ waitMs = coldWaitMs } = {}) {
    if (!state.at || now() - state.at >= state.ttl) {
      const pending = refresh();
      if (!state.at && waitMs > 0) {
        let timer = null;
        await Promise.race([
          pending,
          new Promise((resolve) => {
            timer = setTimeout(resolve, waitMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
      }
    }
    return { names: state.names, fresh: state.fresh };
  }

  return {
    current,
    // The list as last read, without starting a read (for a synchronous mapper).
    names: () => state.names,
    reset() {
      generation += 1;
      inflight = null;
      state = { at: 0, ttl: 0, names: new Map(), fresh: false };
    },
  };
}

// Raster only: an SVG served from this origin could carry script.
export const LINEAR_EMOJI_IMAGE_TYPES = new Set(["image/png", "image/gif", "image/jpeg", "image/webp"]);

async function readCapped(response, maxBytes) {
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length > maxBytes ? null : buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

// A workspace emoji image, fetched with the API key. Only an https URL on
// uploads.linear.app (default port, no credentials) is fetched, so the key
// never goes anywhere else; a redirect is refused rather than followed; only
// raster types are kept; and the body is capped while it streams, so a body
// without a declared length cannot buffer past the cap. Null when refused.
export async function fetchLinearEmojiImage(
  url,
  { token, fetchImpl = fetch, maxBytes = 1024 * 1024, timeoutMs = 8000 } = {},
) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "uploads.linear.app" ||
    parsed.port ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  if (!token) return null;
  const response = await fetchImpl(parsed.href, {
    headers: { Authorization: token },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const discard = () => {
    response.body?.cancel?.().catch(() => {});
    return null;
  };
  if (response.status !== 200) return discard();
  const type = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!LINEAR_EMOJI_IMAGE_TYPES.has(type)) return discard();
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return discard();
  const bytes = await readCapped(response, maxBytes);
  if (!bytes?.length) return null;
  return { type, bytes };
}
