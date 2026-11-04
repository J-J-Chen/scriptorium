// Bounded, private digest of one agent session's transcript: the input to the
// window hover-description model call (window-description.js owns the trigger,
// store and providers; this module only reads and condenses).
//
// Reads a bounded HEAD (opening ask, Codex session_meta) and TAIL (recent
// turns) of the provider transcript, plus a bounded tail of Codex's
// session_index.jsonl (thread name) or Cursor's chat meta.json (title). For
// Cursor the transcript is the CLI's agent-transcripts JSONL, never the
// store.db (agent-resume.js trustedCursorDescribeFiles). Never reads
// history.jsonl, never writes, never logs: the caller passes the text to the
// model on stdin and drops it.
// Every transcript-derived field is redacted BEFORE it is trimmed (a trim can
// cut a secret below a pattern's minimum length and leak its prefix), and raw
// shell command lines never enter the digest at all: a Bash step is its
// description, a command is its program (+ subcommand for known CLIs).
// For a window with no history yet (seedHistory), a Claude digest also carries
// the user's earlier asks from the newest compaction summary in the tail
// (EARLIER IN SESSION), so the model can start one; it is the first section
// dropped to fit the cap and never part of the change keys.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexHome, redactSecrets as redact } from "../../../plugin-sdk.js";

export const DIGEST_CAP = 6000;
// Folded into semanticKey: a digest-format change re-describes once instead of
// matching keys stored by the previous format. 2: the EARLIER IN SESSION seed.
const DIGEST_VERSION = 2;
const HEAD_BYTES = { claude: 128 * 1024, codex: 512 * 1024, cursor: 128 * 1024 };
const CURSOR_META_MAX_BYTES = 64 * 1024;
const TAIL_BYTES = 1024 * 1024;
const INDEX_TAIL_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
// Chars of one raw field kept before the regex passes. Only a prefix or a
// head+tail of a field is ever shown, both far inside this window.
const FIELD_WINDOW = 16 * 1024;
const MAX_ASKS = 5;
const MAX_TURNS = 3;
const MAX_STEERS = 3;
// The compaction seed: the newest user messages it lists, each one line.
const SEED_ITEMS = 12;
const SEED_ITEM_CHARS = 100;
const SEED_REQUEST_CHARS = 400;
const SEED_CAP = 1200;

function defaultCodexIndexPath() {
  return path.join(codexHome(), "session_index.jsonl");
}

// ---------------------------------------------------------------- bounded IO
async function readAt(fh, start, length) {
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, start + off);
    if (!bytesRead) break;
    off += bytesRead;
  }
  return buf.subarray(0, off);
}

// Complete JSONL lines only: a tail window drops its leading partial line and
// every window drops a trailing unterminated one (a record mid-append). Cuts
// land only on '\n', so a multibyte character is never split.
function parseLines(buf, { skipLeading }) {
  let cursor = 0;
  if (skipLeading) {
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return [];
    cursor = nl + 1;
  }
  const out = [];
  while (cursor < buf.length) {
    const nl = buf.indexOf(0x0a, cursor);
    if (nl < 0) break;
    if (nl - cursor > 1 && nl - cursor < MAX_RECORD_BYTES) {
      try {
        const rec = JSON.parse(buf.toString("utf8", cursor, nl));
        if (rec && typeof rec === "object" && !Array.isArray(rec)) out.push(rec);
      } catch {
        // malformed line: skip
      }
    }
    cursor = nl + 1;
  }
  return out;
}

// The last `bytes` of an open file. Reads one byte before the window so a
// window that starts exactly on a record boundary keeps that record.
async function readTailRecords(fh, size, bytes) {
  if (size <= bytes) return parseLines(await readAt(fh, 0, size), { skipLeading: false });
  return parseLines(await readAt(fh, size - bytes - 1, bytes + 1), { skipLeading: true });
}

async function readTranscript(filePath, size, headBytes) {
  if (!size) return { head: [], tail: [], truncated: false };
  const fh = await fs.open(filePath, "r");
  try {
    if (size <= TAIL_BYTES) {
      const recs = parseLines(await readAt(fh, 0, size), { skipLeading: false });
      return { head: recs, tail: recs, truncated: false };
    }
    const head = parseLines(await readAt(fh, 0, Math.min(size, headBytes)), { skipLeading: false });
    const tail = await readTailRecords(fh, size, TAIL_BYTES);
    return { head, tail, truncated: true };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function codexThreadName(indexPath, sessionId) {
  try {
    const fh = await fs.open(indexPath, "r");
    try {
      const { size } = await fh.stat();
      const recs = await readTailRecords(fh, size, INDEX_TAIL_BYTES);
      // Append-only: the last row for an id wins.
      for (let i = recs.length - 1; i >= 0; i -= 1) {
        if (recs[i].id === sessionId) return typeof recs[i].thread_name === "string" ? recs[i].thread_name : null;
      }
    } finally {
      await fh.close().catch(() => {});
    }
  } catch {
    // no index
  }
  return null;
}

// meta.json beside a Cursor chat's store: {title?, cwd, createdAtMs, …}. The
// CLI names the chat (one small call) after the first prompt; until then, and
// for a chat it never names, the title is absent or "New Agent".
async function cursorMetaTitle(metaPath) {
  if (typeof metaPath !== "string" || !path.isAbsolute(metaPath)) return null;
  try {
    const st = await fs.stat(metaPath);
    if (!st.isFile() || st.size > CURSOR_META_MAX_BYTES) return null;
    const title = JSON.parse(await fs.readFile(metaPath, "utf8"))?.title;
    return typeof title === "string" && title.trim() && title.trim() !== "New Agent" ? title : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- text utils
const oneline = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// Cut by UTF-16 index without leaving half a surrogate pair at the cut.
function clip(s, n) {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}
function clipTail(s, n) {
  if (s.length <= n) return s;
  const start = s.length - n;
  const c = s.charCodeAt(start);
  return s.slice(c >= 0xdc00 && c <= 0xdfff ? start + 1 : start);
}
function trim(s, n) {
  const t = oneline(s);
  return t.length <= n ? t : `${clip(t, n).trimEnd()}…`;
}
function headTail(s, n = 400, tailN = 150) {
  const t = oneline(s);
  if (t.length <= n) return t;
  let head = clip(t, n - tailN - 3);
  if (head.includes(" ")) head = head.slice(0, head.lastIndexOf(" "));
  let tail = clipTail(t, tailN);
  if (tail.includes(" ")) tail = tail.slice(tail.indexOf(" ") + 1);
  return `${head.trimEnd()} … ${tail.trimStart()}`;
}
function stripMarkdown(s) {
  return String(s ?? "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/```[\s\S]*$/, " [code] ")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
    .replace(/\s*\|\s*/g, " | ")
    .replace(/\*\*|__/g, "")
    .replace(/^#{1,6}\s*/gm, "");
}
function bounded(s) {
  const t = String(s ?? "");
  return t.length <= 2 * FIELD_WINDOW ? t : `${clip(t, FIELD_WINDOW)}\n…\n${clipTail(t, FIELD_WINDOW)}`;
}

// redact(): src/server/core/redact.js redactSecrets (phase 4 increment 4.9),
// whose rules the server's logger shares; every input is bounded() first (the
// email rule is quadratic on a long run with no "@").
const safe = (s, n) => trim(redact(bounded(s)), n);
const safeHT = (s, n) => headTail(stripMarkdown(redact(bounded(s))), n);
const safeHead = (s, n) => trim(stripMarkdown(redact(bounded(s))), n);

const HANDOFF_RE =
  /\b(let me know|tell me|once you(?:'ve| have)?|when you(?:'ve| have)?|after you(?:'ve| have)?|your call|up to you|reply with|say the word|want me to|your ok)\b/i;
// Both take the already-redacted one-line reply.
// A "?" ends a question only before a space, quote, bracket or the end: a URL's
// query ("…/instances?project=x") never reads as the assistant asking.
function lastQuestion(t) {
  const qs = t.match(/[^.?!:]*\?(?=[\s"'”)\]]|$)/g);
  if (!qs) return null;
  const q = qs.at(-1).trim();
  if (t.length - (t.lastIndexOf(q) + q.length) > 160) return null;
  return trim(q, 200);
}
const endsWithHandoff = (t) => HANDOFF_RE.test(clipTail(t, 220));

function rel(ms, now) {
  if (!Number.isFinite(ms)) return "?";
  const d = Math.max(0, (now - ms) / 1000);
  if (d < 90) return `${Math.round(d)}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 172800) return d < 36000 ? `${(d / 3600).toFixed(1)}h ago` : `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}
function dur(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 90) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}
const tsMs = (v) => (typeof v === "number" ? (v > 1e11 ? v : v * 1000) : Date.parse(v ?? ""));
const base = (p) => path.basename(String(p ?? "")) || "";
// A home-dir cwd's basename is the account name: never hand that to the model.
function dirLabel(p) {
  if (!p) return "?";
  return path.resolve(String(p)) === os.homedir() ? "the home directory" : safe(base(p), 60) || "?";
}
const appState = (entry) => {
  const s = entry.activity?.state;
  return typeof s === "string" && /^[a-z][a-z-]{0,23}$/.test(s) ? s : "?";
};

const SUBCOMMAND_CLIS = new Set(["git", "gh", "npm", "pnpm", "yarn", "node", "docker", "kubectl",
  "gcloud", "tilt", "make", "cargo", "go", "uv", "pip", "brew", "launchctl", "vercel", "codex", "claude"]);
const CMD_WRAPPERS = new Set(["sudo", "env", "time", "nohup", "exec", "command", "builtin", "nice"]);
const CMD_SETUP = new Set(["cd", "pushd", "popd", "export", "unset", "set", "source", ".", "true", ":"]);
// Program (+ subcommand for known CLIs) of the first real command in a shell
// line. Never any argument: arguments carry tokens, URLs and KEY=value pairs.
function commandSummary(line) {
  for (const segment of String(line ?? "").split(/&&|\|\||[;|\n]/)) {
    const argv = segment.trim().split(/\s+/).filter(Boolean);
    while (argv.length && (CMD_WRAPPERS.has(argv[0]) || /^[A-Za-z_]\w*=/.test(argv[0]))) argv.shift();
    if (!argv.length || CMD_SETUP.has(argv[0])) continue;
    const prog = base(argv[0]);
    if (!/^[A-Za-z][\w.+-]{0,30}$/.test(prog)) return "command";
    const sub = SUBCOMMAND_CLIS.has(prog) && /^[a-z][\w-]{0,30}$/.test(argv[1] || "") ? ` ${argv[1]}` : "";
    return `${prog}${sub}`;
  }
  return "command";
}

function stepsLine(steps, suffix = "") {
  if (!steps.length) return "  tools: none";
  const comp = [];
  for (const s of steps) {
    if (comp.length && comp.at(-1)[0] === s) comp.at(-1)[1] += 1;
    else comp.push([s, 1]);
  }
  const shown = comp.slice(-8);
  const more = comp.length - shown.length;
  return `  tools (${steps.length}${suffix}): ${more > 0 ? `(+${more} earlier) ` : ""}${shown
    .map(([a, n]) => (n > 1 ? `${a} x${n}` : a))
    .join("; ")}`;
}
function askLines(items, now) {
  const out = [];
  for (const [ms, text] of items) {
    const key = oneline(text).toLowerCase();
    if (out.length && out.at(-1).key === key) {
      out.at(-1).ms = ms;
      out.at(-1).n += 1;
    } else out.push({ ms, text, n: 1, key });
  }
  return out
    .slice(-MAX_ASKS)
    .map(({ ms, text, n }) => `- [${rel(ms, now)}]${n > 1 ? ` (x${n}, latest)` : ""} ${safe(text, 250)}`);
}
function stateLine(s, now) {
  if (!s) return "unknown";
  if (s.error) return `turn ended with an error ${rel(s.endMs, now)}: ${safe(s.error, 160)}`;
  if (s.ended) {
    const took = Number.isFinite(s.startMs) && Number.isFinite(s.endMs)
      ? ` (turn took ${dur((s.endMs - s.startMs) / 1000)})` : "";
    const reply = oneline(stripMarkdown(redact(bounded(s.final))));
    const q = lastQuestion(reply);
    let line = q
      ? `waiting on the user, finished ${rel(s.endMs, now)}${took}; assistant asked: "${q}"`
      : endsWithHandoff(reply)
        ? `waiting on the user, finished ${rel(s.endMs, now)}${took}; reply ends handing the user a next step`
        : `finished ${rel(s.endMs, now)}${took}, waiting for next ask`;
    if (s.interrupted) line += "; the user interrupted it";
    if (s.pendingWf) line += `; ${s.pendingWf} background workflow(s) still running, agent will report when it ends`;
    return line;
  }
  const run = Number.isFinite(s.startMs) ? `turn running for ${dur((now - s.startMs) / 1000)}` : "turn running";
  return `${run}, last transcript write ${rel(s.lastMs, now)}`;
}

// Final redaction pass, then fit DIGEST_CAP by dropping the compaction seed,
// then the oldest turns, then the oldest asks, then the recap, so the latest
// turn is the last to go.
function compose(d) {
  let omitted = 0;
  const render = () => redact([
    ...d.header,
    ...(d.opening ? [d.opening] : []),
    ...(d.recap ? [d.recap] : []),
    ...(d.earlier || []),
    "LATER ASKS IN READ WINDOW (last 5, oldest first):",
    ...(d.asks.length ? d.asks : ["- (none besides the opening ask)"]),
    "LAST TURNS (oldest first):",
    ...(omitted ? [`(${omitted} older turn(s) omitted to fit)`] : []),
    ...d.turns.flat(),
    ...d.footer,
  ].join("\n"));
  let text = render();
  if (text.length > DIGEST_CAP && d.earlier) {
    d.earlier = null;
    text = render();
  }
  while (text.length > DIGEST_CAP && d.turns.length > 1) {
    d.turns.shift();
    omitted += 1;
    text = render();
  }
  while (text.length > DIGEST_CAP && d.asks.length > 1) {
    d.asks.shift();
    text = render();
  }
  if (text.length > DIGEST_CAP && d.recap) {
    d.recap = null;
    text = render();
  }
  if (text.length > DIGEST_CAP) {
    text = clip(text, DIGEST_CAP);
    const nl = text.lastIndexOf("\n");
    if (nl > DIGEST_CAP / 2) text = text.slice(0, nl);
  }
  return text;
}

// ------------------------------------------------------------------- Claude
const SLASH_NOISE =
  /^\/(exit|quit|login|logout|usage|resume|clear|compact|cost|status|model|effort|config|help|context|doctor|permissions|rename|memory|hooks|mcp|agents|ide|vim|theme|terminal-setup|statusline|fast|btw)\b/;
// Records that look like typed input but are not asks; only some carry isMeta.
const NOISE_PREFIXES = [
  "<local-command", "<system-reminder>", "Caveat:", "[Request interrupted",
  "<bash-stdout>", "<bash-stderr>", "<task-notification>",
  "This session is being continued from a previous conversation",
];
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "Read"]);

function claudeText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  if (content.some((b) => b?.type === "tool_result")) return null;
  const texts = content.filter((b) => b?.type === "text").map((b) => String(b.text ?? ""));
  return texts.length ? texts.join("\n") : null;
}

// {kind: "human"|"shell"|"slash"|"task", text} for a record that starts a
// turn, else null.
function claudeTrigger(r) {
  if (r?.type !== "user" || r.isSidechain || r.isCompactSummary || r.isVisibleInTranscriptOnly) return null;
  const origin = r.origin?.kind;
  const raw = claudeText(r.message?.content);
  if (raw == null) return null;
  const s = raw.trimStart();
  if (origin === "task-notification" || s.startsWith("<task-notification>")) {
    const m = /<summary>([\s\S]*?)<\/summary>/.exec(s);
    return { kind: "task", text: m ? m[1] : "background task finished" };
  }
  if (r.isMeta) return null; // skill bodies, peers, auto-continue, scheduled, images
  if (origin && origin !== "human") return null;
  if (!s || NOISE_PREFIXES.some((p) => s.startsWith(p))) return null;
  if (s.startsWith("<bash-input>")) {
    const m = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(s);
    return { kind: "shell", text: commandSummary(m ? m[1] : "") };
  }
  if (s.startsWith("<command-name>") || s.startsWith("<command-message>")) {
    const name = (/<command-name>([\s\S]*?)<\/command-name>/.exec(s)?.[1] || "").trim();
    const args = (/<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1] || "").trim();
    if (!name) return null;
    const cmd = name.startsWith("/") ? name : `/${name}`;
    if (SLASH_NOISE.test(cmd)) return null;
    return { kind: "slash", text: `${cmd}${args ? ` ${args}` : ""}` };
  }
  if (SLASH_NOISE.test(s)) return null; // bare "/compact" string records
  return { kind: "human", text: s };
}

function claudeStep(b) {
  const name = String(b?.name || "tool");
  const inp = b?.input && typeof b.input === "object" ? b.input : {};
  if (name === "Bash") return inp.description ? safe(inp.description, 70) : "Bash";
  if (FILE_TOOLS.has(name)) return `${name} ${safe(base(inp.file_path || inp.notebook_path), 60)}`.trim();
  if (name === "Task" || name === "Agent") return `${name}: ${safe(inp.description || inp.subagent_type || "", 50)}`;
  if (name === "Skill") return `Skill ${safe(inp.skill || "", 40)}`;
  if (name === "Artifact") return `Artifact ${safe(inp.action || "publish", 20)}`;
  if (name.startsWith("mcp__")) return `mcp ${safe(name.split("__").slice(1).join("/"), 50)}`;
  return safe(name, 40);
}

const startsInterrupted = (t) => String(t ?? "").startsWith("[Request interrupted");

function summarizeClaudeTurn(turn) {
  const s = { steps: [], final: null, finalMs: NaN, endMs: NaN, lastMs: NaN, startMs: turn.trigMs,
    interrupted: false, pendingWf: 0, error: null, ended: false };
  const pending = new Set();
  let assistantMs = NaN;
  let interruptMs = NaN;
  for (const r of turn.recs) {
    const ms = tsMs(r.timestamp);
    if (Number.isFinite(ms)) s.lastMs = ms;
    if (r.type === "assistant") {
      // A synthetic API-error record is the turn's outcome, never its reply.
      if (r.message?.model === "<synthetic>" || r.isApiErrorMessage) {
        s.error = claudeText(r.message?.content) || r.error || "API error";
        s.endMs = ms;
        continue;
      }
      assistantMs = ms;
      for (const b of Array.isArray(r.message?.content) ? r.message.content : []) {
        if (b?.type === "tool_use") {
          s.steps.push(claudeStep(b));
          if (b.id) pending.add(b.id);
          s.error = null;
        } else if (b?.type === "text" && String(b.text ?? "").trim()) {
          s.final = b.text;
          s.finalMs = ms;
          s.error = null;
        }
      }
    } else if (r.type === "user") {
      const c = r.message?.content;
      if (typeof c === "string" && startsInterrupted(c)) {
        s.interrupted = true;
        interruptMs = ms;
      }
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type === "tool_result") pending.delete(b.tool_use_id);
        else if (b?.type === "text" && startsInterrupted(b.text)) {
          s.interrupted = true;
          interruptMs = ms;
        }
      }
    } else if (r.type === "system" && (r.subtype === "stop_hook_summary" || r.subtype === "turn_duration")) {
      s.endMs = ms;
      if (r.subtype === "turn_duration") s.pendingWf = Number(r.pendingWorkflowCount) || 0;
    }
  }
  const stopped = Number.isFinite(s.endMs) && !pending.size && !(s.finalMs > s.endMs);
  const interruptedLast = s.interrupted && !(assistantMs > interruptMs);
  s.ended = stopped || interruptedLast || Boolean(s.error);
  if (s.ended && !Number.isFinite(s.endMs)) s.endMs = Number.isFinite(interruptMs) ? interruptMs : s.lastMs;
  return s;
}

// The summary Claude writes when it compacts ("This session is being
// continued…"): numbered sections, plain, bold ("6. **All user messages:**")
// or markdown ("## 9. All user messages"), among them a list of every user
// message (sub-points indented deeper) and the primary request. Inside a
// section the summarizer adds its own labels ("**Earlier asks:**", an indented
// "Title:" line) and numbered lists, and a message can carry numbered lines of
// its own, so only a heading of the section heading's own shape ends it.
const SEED_QUOTE_RE = /^(?:\*\*[^*]*\*\*:?\s*)?["“]/;

// A heading-shaped line (indent 0-3): markdown with its level, numbered with
// its number (bold or not) and whether its text opens a quote, a bold-only
// line or a "Title:" line; null for anything else.
function headingShape(line) {
  const indent = /^ */.exec(line)[0].length;
  if (indent > 3) return null;
  const body = line.slice(indent);
  const md = /^(#{1,6})\s/.exec(body);
  if (md) return { kind: "md", level: md[1].length, indent };
  const num = /^(?:\*\*)?(\d+)[.)]\s+(?:\*\*)?(.?)/.exec(body);
  if (num) return { kind: "num", n: Number(num[1]), quoted: SEED_QUOTE_RE.test(num[2]), indent };
  if (/^\*\*[^*]+\*\*:?\s*$/.test(body)) return { kind: "bold", indent };
  if (/^[A-Z][\w ()/&-]{0,60}:\s*$/.test(body)) return { kind: "title", indent };
  return null;
}

// Whether `shape` closes the section `start` opened: a markdown heading at its
// level or above (any markdown heading after another kind), else the same kind
// at its indent or less; for a numbered one, a higher number that opens no
// quote (a numbered list, or a message's own "2." line, stays inside).
function endsSection(shape, start) {
  if (!shape || shape.indent > start.indent) return false;
  if (shape.kind === "md") return start.kind !== "md" || shape.level <= start.level;
  if (shape.kind !== start.kind) return false;
  return shape.kind !== "num" || (shape.n > start.n && !shape.quoted);
}

// The lines under the first heading matching `re` (with the heading's own text
// after its colon), up to the heading that ends it (none inside a ``` fence);
// null when there is none.
function summarySection(lines, re) {
  const start = lines.findIndex((line) => headingShape(line) && re.test(line));
  if (start < 0) return null;
  const shape = headingShape(lines[start]);
  const out = [lines[start].includes(":") ? lines[start].replace(/^.*?:(?:\*\*)?\s*/, "") : ""];
  let fenced = false;
  for (const line of lines.slice(start + 1)) {
    if (!fenced && endsSection(headingShape(line), shape)) break;
    if (/^\s*```/.test(line)) fenced = !fenced;
    out.push(line);
  }
  return out;
}

// One item per top-level list line, of the first item's marker ("-", "*",
// "•", or "1.") at its indent or less. Deeper lines, other markers and wrapped
// text join the item above them; after a blank line only deeper ones do. A
// label line (bold-only, "Title:" or markdown) joins nothing and starts a new
// group: when some group quotes a message, the groups that quote none (the
// summarizer's own notes and rules) are dropped.
function seedItems(lines) {
  const items = [];
  let top = null, open = false, fenced = false, group = 0;
  for (const line of lines) {
    const indent = /^\s*/.exec(line)[0].length;
    const item = fenced ? null : /^\s*(?:([-*•])|\d+[.)])\s+(.*)$/.exec(line);
    const shape = fenced ? null : headingShape(line);
    if (item && (!top || (indent <= top.indent && Boolean(item[1]) === top.bullet))) {
      top ??= { indent, bullet: Boolean(item[1]) };
      items.push({ text: item[2], group });
      open = true;
    } else if (!fenced && !line.trim()) {
      open = false;
    } else if (shape && shape.kind !== "num") {
      open = false;
      group += 1;
    } else if (line.trim() && items.length && (open || indent > top.indent)) {
      items[items.length - 1].text += ` ${line.trim().replace(/^[-*•]\s+/, "")}`;
    }
    if (/^\s*```/.test(line)) fenced = !fenced;
  }
  const quoting = new Set(items.filter((it) => SEED_QUOTE_RE.test(it.text)).map((it) => it.group));
  return items.filter((it) => !quoting.size || quoting.has(it.group)).map((it) => it.text);
}

// The EARLIER IN SESSION lines from the newest compaction summary in the tail:
// the newest SEED_ITEMS user messages it lists, else its primary request;
// null when it has neither (or there is no summary).
function compactionSeed(tail, now) {
  let summary = null;
  for (const r of tail) if (r.type === "user" && r.isCompactSummary && !r.isSidechain) summary = r;
  const text = summary ? claudeText(summary.message?.content) : null;
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  const asks = summarySection(lines, /all user messages/i);
  let body = asks ? seedItems(asks).slice(-SEED_ITEMS).map((item) => safeHead(item, SEED_ITEM_CHARS)).filter(Boolean)
    .map((item) => `- ${item}`) : [];
  if (!body.length) {
    const request = safeHead(summarySection(lines, /primary request/i)?.join(" ") ?? "", SEED_REQUEST_CHARS);
    if (request) body = [`- Primary request: ${request}`];
  }
  if (!body.length) return null;
  const heading = `EARLIER IN SESSION (from Claude's compaction summary, ${rel(tsMs(summary.timestamp), now)}):`;
  while (body.length > 1 && [heading, ...body].join("\n").length > SEED_CAP) body.shift();
  return [heading, ...body];
}

function claudeDigest({ head, tail, truncated, entry, now, seedHistory }) {
  let title = null, agentName = null, lastPrompt = null, branch = null, agentCwd = null, recap = null;
  let askCount = 0; // turnPosition.promptIndex counts the user's prompts only (task wakes don't bump it)
  let opening = null;
  for (const r of head) {
    const t = claudeTrigger(r);
    if (t && (t.kind === "human" || t.kind === "slash")) {
      opening = { ms: tsMs(r.timestamp), text: t.text };
      break;
    }
  }
  const root = [];
  for (const r of tail) {
    if (r.type === "ai-title" && typeof r.aiTitle === "string" && r.aiTitle) title = r.aiTitle;
    else if (r.type === "agent-name" && typeof r.agentName === "string" && r.agentName) agentName = r.agentName;
    else if (r.type === "last-prompt" && typeof r.lastPrompt === "string" && r.lastPrompt) lastPrompt = r.lastPrompt;
    else if (r.type === "system" && r.subtype === "away_summary" && r.content) recap = { ms: tsMs(r.timestamp), text: r.content };
    if (r.isSidechain) continue;
    if (typeof r.gitBranch === "string" && r.gitBranch) branch = r.gitBranch;
    if (typeof r.cwd === "string" && r.cwd) agentCwd = r.cwd;
    if (r.type === "user" && Number.isSafeInteger(r.turnPosition?.promptIndex)) {
      askCount = Math.max(askCount, r.turnPosition.promptIndex);
    }
    if (r.type === "user" || r.type === "assistant" || r.type === "system") root.push(r);
  }
  if (!branch) {
    for (const r of head) if (!r.isSidechain && typeof r.gitBranch === "string" && r.gitBranch) branch = r.gitBranch;
  }
  const turns = [];
  let cur = null;
  for (const r of root) {
    const t = claudeTrigger(r);
    if (t) {
      cur = { trig: t, trigMs: tsMs(r.timestamp), recs: [] };
      turns.push(cur);
      continue;
    }
    if (!cur) turns.push((cur = { trig: null, trigMs: NaN, recs: [] }));
    cur.recs.push(r);
  }
  const describable = opening || title || agentName || lastPrompt || recap ||
    turns.some((t) => t.trig || t.recs.some((r) => r.type === "assistant"));
  if (!describable) return null;

  const last = turns.slice(-MAX_TURNS);
  const sums = last.map(summarizeClaudeTurn);
  const cwd = entry.cwd || agentCwd;
  const elsewhere = agentCwd && agentCwd !== cwd && !agentCwd.includes("/.claude/") && !agentCwd.startsWith("/private/tmp")
    ? `; agent last worked in ${dirLabel(agentCwd)}` : "";
  const header = [
    `WINDOW: Claude Code session in ${dirLabel(cwd)} (branch ${branch === "HEAD" ? "detached HEAD" : branch ? safe(branch, 80) : "?"})${elsewhere}`,
    `STARTED: ${rel(tsMs(entry.createdAt), now)}${askCount ? `; ${askCount} asks from the user so far` : ""}`,
    `TOPIC (Claude's auto title): ${safe(agentName || title || "(none)", 120)}`,
    `STATE: ${stateLine(sums.at(-1), now)} [app: ${appState(entry)}]`,
  ];
  const asks = turns.filter((t) => t.trig && t.trig.kind !== "task")
    .map((t) => [t.trigMs, t.trig.kind === "shell" ? `!${t.trig.text}` : t.trig.text]);
  if (opening && asks.length && oneline(asks[0][1]) === oneline(opening.text)) asks.shift();
  const askList = askLines(asks, now);
  if (!askList.length && lastPrompt && oneline(lastPrompt) !== oneline(opening?.text)) {
    askList.push(`- [?] ${safe(lastPrompt, 250)}`);
  }
  const turnBlocks = last.map((t, i) => {
    const s = sums[i];
    const label = !t.trig ? "(turn began before the read window)"
      : t.trig.kind === "task" ? `background task finished: ${safe(t.trig.text, 120)}`
        : t.trig.kind === "shell" ? `the user ran shell: ${t.trig.text}`
          : `the user: ${safe(t.trig.text, 160)}`;
    return [
      `* Turn [${rel(t.trigMs, now)}] ${label}${s.interrupted ? " (the user interrupted it)" : ""}`,
      stepsLine(s.steps),
      s.error ? `  error: ${safe(s.error, 200)}`
        : s.final ? `  reply: ${safeHT(s.final, 400)}`
          : s.interrupted ? "  reply: (none: interrupted)" : "  reply: (none yet)",
    ];
  });
  const lastSum = sums.at(-1);
  return {
    header,
    opening: opening ? `OPENING ASK (${rel(opening.ms, now)}): ${safe(opening.text, 350)}` : null,
    recap: recap ? `CLAUDE'S OWN RECAP (${rel(recap.ms, now)}): ${safe(recap.text, 300)}` : null,
    earlier: seedHistory ? compactionSeed(tail, now) : null, // never in `semantic`
    asks: askList,
    turns: turnBlocks,
    footer: truncated ? ["(read window: last 1 MB of transcript)"] : [],
    semantic: [root.at(-1)?.uuid ?? null, title, agentName, lastSum?.ended ?? null],
  };
}

// -------------------------------------------------------------------- Codex
const CODEX_NOISE = /^\s*(<|# AGENTS\.md)/; // env/AGENTS/skill/turn_aborted wrappers (pre-kinds rollouts)

function codexUserText(p) {
  if (p?.type !== "message" || p.role !== "user") return null;
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const text = (Array.isArray(p.content) ? p.content : [])
    .filter((b) => b?.type === "input_text").map((b) => String(b.text ?? "")).join("\n");
  if (Array.isArray(kinds) && kinds.length) return kinds.includes("user.text") && text.trim() ? text : null;
  return text.trim() && !CODEX_NOISE.test(text) ? text : null;
}

function codexCmdStep(item) {
  const pc = Array.isArray(item.parsed_cmd) ? item.parsed_cmd[0] : null;
  if (pc?.type === "read") return `read ${safe(pc.name || base(pc.path), 60)}`;
  if (pc?.type === "search") return "search"; // the query is command text too
  if (pc?.type === "list_files") return "list files";
  const script = Array.isArray(item.command) ? item.command.at(-1) : item.command;
  return `run ${commandSummary(pc?.cmd || script)}`;
}

function codexDigest({ head, tail, truncated, entry, now, threadName }) {
  let branch = null, opening = null, cwd = entry.cwd;
  for (const r of head) {
    if (r.type === "session_meta" && typeof r.payload?.git?.branch === "string") branch = r.payload.git.branch;
    const text = r.type === "response_item" ? codexUserText(r.payload) : null;
    if (text) {
      opening = { ms: tsMs(r.timestamp), text };
      break;
    }
  }
  const turns = [];
  const byId = new Map();
  const turnFor = (id, ms) => {
    if (!byId.has(id)) {
      const t = { id, startMs: NaN, endMs: NaN, lastMs: ms, final: null, commentary: null,
        steps: [], user: [], preWindow: true, interrupted: false, error: null };
      byId.set(id, t);
      turns.push(t);
    }
    return byId.get(id);
  };
  const otherCwds = [];
  for (const r of tail) {
    const p = r.payload && typeof r.payload === "object" ? r.payload : {};
    const ms = tsMs(r.timestamp);
    // Group by the root turn: a sub-agent's records belong to the turn that spawned it.
    const tid = p.root_turn_id || p.turn_id || p.internal_chat_message_metadata_passthrough?.turn_id;
    if (r.type === "turn_context" && typeof p.cwd === "string" && p.cwd) cwd = p.cwd;
    if (r.type === "event_msg" && p.type === "task_started") {
      if (p.turn_attribution?.parent_turn_id || !tid) continue; // sub-agent turn
      const t = turnFor(tid, ms);
      t.startMs = tsMs(p.started_at) || ms;
      t.preWindow = false;
      continue;
    }
    if (r.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) {
      // A sub-agent's turn ending is not the root turn ending.
      if (!tid || (p.turn_id && p.root_turn_id && p.turn_id !== p.root_turn_id)) continue;
      const t = turnFor(tid, ms);
      t.endMs = tsMs(p.completed_at) || ms;
      if (!Number.isFinite(t.startMs) && p.started_at) t.startMs = tsMs(p.started_at);
      if (typeof p.last_agent_message === "string" && p.last_agent_message) t.final = p.last_agent_message;
      if (p.type === "turn_aborted") t.interrupted = true;
      if (p.error?.message) t.error = String(p.error.message);
      continue;
    }
    if (!tid) continue;
    const t = turnFor(tid, ms);
    if (Number.isFinite(ms)) t.lastMs = ms;
    if (r.type === "response_item" && p.type === "message" && p.role === "assistant") {
      const text = (Array.isArray(p.content) ? p.content : [])
        .filter((b) => b?.type === "output_text").map((b) => String(b.text ?? "")).join("");
      if (text.trim()) {
        if (p.phase === "final_answer") t.final = text;
        else t.commentary = text;
      }
    } else if (r.type === "response_item" && p.type === "message" && p.role === "user") {
      const text = codexUserText(p);
      if (text) t.user.push([ms, text]);
    } else if (r.type === "event_msg" && p.type === "item_completed") {
      const it = p.item && typeof p.item === "object" ? p.item : {};
      if (it.type === "CommandExecution") {
        const wc = String(it.cwd ?? "").replace(/^file:\/\//, "");
        if (wc && wc !== cwd) otherCwds.push(dirLabel(wc));
        t.steps.push(codexCmdStep(it));
      } else if (it.type === "FileChange") {
        const ch = it.changes || {};
        for (const fp of Array.isArray(ch) ? ch.map((c) => c?.path || "") : Object.keys(ch)) {
          t.steps.push(`edit ${safe(base(fp), 60)}`);
        }
      } else if (it.type === "McpToolCall") t.steps.push(`mcp ${safe(it.server, 30)}/${safe(it.tool, 40)}`);
      else if (it.type === "SubAgentActivity" && (it.kind === "spawned" || it.kind === "completed")) {
        t.steps.push(`subagent ${safe(String(it.agent_path ?? "").split("/").at(-1), 40)} ${it.kind}`);
      } else if (it.type === "Extension" && it.kind === "web.search") t.steps.push("web search");
    } else if (r.type === "response_item" && p.type === "custom_tool_call" && p.name === "apply_patch") {
      for (const m of String(p.input ?? "").matchAll(/\*\*\* (?:Update|Add|Delete) File: (\S+)/g)) {
        t.steps.push(`edit ${safe(base(m[1]), 60)}`);
      }
    } else if (r.type === "response_item" && p.type === "function_call" &&
      ["spawn_agent", "followup_task", "request_user_input_async"].includes(p.name)) {
      let a = {};
      try {
        a = JSON.parse(p.arguments || "{}") || {};
      } catch {
        // opaque arguments
      }
      t.steps.push(`${p.name} ${safe(String(a.target || a.name || a.agent_path || "").split("/").at(-1), 40)}`.trim());
    }
  }
  const live = turns.filter((t) => t.steps.length || t.final || t.commentary || t.user.length || Number.isFinite(t.startMs));
  if (!opening && !threadName && !live.length) return null;

  const last = live.slice(-MAX_TURNS);
  const lt = last.at(-1);
  const sum = lt && {
    startMs: lt.startMs, endMs: lt.endMs, lastMs: lt.lastMs, final: lt.final, error: lt.error,
    interrupted: lt.interrupted, ended: Number.isFinite(lt.endMs), pendingWf: 0,
  };
  const wts = [...new Set(otherCwds)].slice(-3);
  const header = [
    `WINDOW: Codex session in ${dirLabel(cwd)} (branch ${branch ? safe(branch, 80) : "?"} at session start${wts.length ? `; commands also ran in ${wts.join(", ")}` : ""})`,
    `STARTED: ${rel(tsMs(entry.createdAt), now)}`,
    `TOPIC (Codex thread name): ${safe(threadName || "(none)", 120)}`,
    `STATE: ${stateLine(sum, now)} [app: ${appState(entry)}]`,
  ];
  const asks = live.flatMap((t) => t.user);
  if (opening && asks.length && oneline(asks[0][1]) === oneline(opening.text)) asks.shift();
  const turnBlocks = last.map((t) => {
    const [first, ...steers] = t.preWindow ? [null, ...t.user] : t.user;
    const shownSteers = steers.slice(-MAX_STEERS);
    const lines = [
      `* Turn [${rel(t.startMs, now)}] ${first ? `the user: ${safe(first[1], 160)}` : "(trigger not in read window)"}${t.interrupted ? " (interrupted)" : ""}`,
    ];
    if (steers.length > shownSteers.length) lines.push(`  (+${steers.length - shownSteers.length} earlier mid-turn messages from the user)`);
    for (const [ms, text] of shownSteers) lines.push(`  the user steered mid-turn (${rel(ms, now)}): ${safe(text, 160)}`);
    lines.push(stepsLine(t.steps, t.preWindow ? " in read window" : ""));
    if (t.error) lines.push(`  error: ${safe(t.error, 200)}`);
    if (t.final) lines.push(`  reply: ${safeHT(t.final, 400)}`);
    else if (t.commentary) lines.push(`  latest progress note (turn not finished): ${safeHT(t.commentary, 400)}`);
    else lines.push("  reply: (none yet)");
    return lines;
  });
  return {
    header,
    opening: opening ? `OPENING ASK (${rel(opening.ms, now)}): ${safe(opening.text, 350)}` : null,
    recap: null,
    asks: askLines(asks, now),
    turns: turnBlocks,
    footer: truncated ? ["(read window: last 1 MB of rollout)"] : [],
    semantic: [lt?.id ?? null, lt?.endMs ?? null, lt?.user.length ?? 0, threadName],
  };
}

// ------------------------------------------------------------------- Cursor
// The CLI's agent-transcripts JSONL: {role: "user"|"assistant", message:
// {content: [text | tool_use{name, input}]}} records and at most one
// {type: "turn_ended", status, error?} line, always the last (the writer
// rewrites the file at a turn's start, dropping the previous one). No per-record
// timestamps (an ask's <timestamp> is local time to the minute with its UTC
// offset; the file's mtime stands in for the last write) and no tool results.
// A reasoning model's reasoning is appended to its text after a blank line:
// GPT-style summaries ("**Checking file paths**" then "I need to…") are cut
// off; free-form reasoning (Sonnet) has no marker, so a reply is shown from its
// head.
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const CURSOR_TS_RE = /(\w{3}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) (AM|PM) \(UTC([+-])(\d{1,2})(?::?(\d{2}))?\)/;
// "Monday, Sep 28, 2026, 2:26 PM (UTC-7)" -> epoch ms, NaN if not that shape.
function cursorTs(text) {
  const m = CURSOR_TS_RE.exec(String(text ?? ""));
  if (!m || !Object.hasOwn(MONTHS, m[1])) return NaN;
  const hour = (Number(m[4]) % 12) + (m[6] === "PM" ? 12 : 0);
  const offset = (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9] || 0));
  return Date.UTC(Number(m[3]), MONTHS[m[1]], Number(m[2]), hour, Number(m[5])) - offset * 60_000;
}

const cursorText = (r) => (Array.isArray(r?.message?.content) ? r.message.content : [])
  .filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n");

// {kind: "human", ms, text} for a typed ask, {kind: "task", ms} for a
// background-task notice (the CLI strips its <system_notification>, leaving
// only the <timestamp>), else null (injected tool or subagent catalogs).
function cursorTrigger(r) {
  if (r?.role !== "user") return null;
  const raw = cursorText(r);
  const ms = cursorTs(/<timestamp>([\s\S]*?)<\/timestamp>/.exec(raw)?.[1]);
  const query = /<user_query>([\s\S]*?)<\/user_query>/.exec(raw);
  if (query) return query[1].trim() ? { kind: "human", ms, text: query[1].trim() } : null;
  return raw.replace(/<timestamp>[\s\S]*?<\/timestamp>/g, "").trim() ? null : { kind: "task", ms };
}

// A reasoning summary appended after the reply (GPT-family models): a paragraph
// that is only a bold "-ing" heading, then first-person musing, to the end.
const CURSOR_REASONING_RE = /(?:^|\n\n)\*\*[A-Z][a-z]+ing\b[^*\n]{0,80}\*\*\n\n(?:I(?:'m|'ll|'ve| need| should| want| think| must| wonder| realize| have| also| can| will)|Let me|Let's|The user|It seems|It looks|Okay|OK|Hmm|Now I)\b[\s\S]*$/;
const cursorReply = (text) => String(text ?? "").replace(CURSOR_REASONING_RE, "").replace(/\[REDACTED\]/g, "").trim();

function cursorStep(b, cwd, otherCwds) {
  const name = String(b?.name || "tool");
  const inp = b?.input && typeof b.input === "object" ? b.input : {};
  if (name === "Shell") {
    const wd = typeof inp.working_directory === "string" ? inp.working_directory : "";
    if (wd && cwd && path.resolve(wd) !== path.resolve(cwd)) otherCwds.push(dirLabel(wd));
    return inp.description ? safe(inp.description, 70) : `run ${commandSummary(inp.command)}`;
  }
  if (name === "Read" || name === "ReadFile") return `read ${safe(base(inp.path), 60)}`.trim();
  if (["StrReplace", "Write", "Delete", "EditNotebook"].includes(name)) return `${name} ${safe(base(inp.path), 60)}`.trim();
  if (name === "Grep" || name === "rg") return "search"; // the pattern is query text
  if (name === "Glob") return "list files";
  if (name === "Task" || name === "Subagent") return `${name}: ${safe(inp.description || inp.subagent_type || "", 50)}`;
  if (name === "AwaitShell" || name === "Await") return "wait";
  if (name === "CallDynamicTool") return `mcp ${safe(inp.namespace, 30)}/${safe(inp.toolName, 40)}`;
  if (name === "WebSearch") return "web search";
  if (name === "WebFetch") return "web fetch";
  return safe(name, 40);
}

function cursorDigest({ head, tail, truncated, entry, now, title, mtimeMs }) {
  let opening = null;
  for (const r of head) {
    const t = cursorTrigger(r);
    if (t?.kind === "human") {
      opening = { ms: t.ms, text: t.text };
      break;
    }
  }
  const turns = [];
  const otherCwds = [];
  let cur = null;
  let endedAs = null;
  // Background-task notices arrive in a run just before the next ask, in the
  // same minute, and are answered with it: one starts a turn of its own only
  // when the agent answers it before any ask.
  let notice = null;
  for (const r of tail) {
    if (r.type === "turn_ended") {
      endedAs = { status: String(r.status ?? ""), error: typeof r.error === "string" ? r.error : null };
      continue;
    }
    const t = cursorTrigger(r);
    if (t?.kind === "task") {
      notice ??= t;
      continue;
    }
    if (t || (notice && r.role === "assistant")) {
      cur = { trig: t || notice, steps: [], final: null };
      turns.push(cur);
      endedAs = null; // a turn_ended only ever ends the turn it follows
      notice = null;
      if (t) continue;
    }
    if (r.role !== "assistant") continue;
    if (!cur) turns.push((cur = { trig: null, steps: [], final: null }));
    for (const b of Array.isArray(r.message?.content) ? r.message.content : []) {
      if (b?.type === "tool_use") {
        if (typeof b.input === "string" && b.name === "ApplyPatch") {
          for (const m of b.input.matchAll(/\*\*\* (?:Update|Add|Delete) File: (\S+)/g)) cur.steps.push(`edit ${safe(base(m[1]), 60)}`);
        } else cur.steps.push(cursorStep(b, entry.cwd, otherCwds));
      } else if (b?.type === "text" && cursorReply(b.text)) cur.final = cursorReply(b.text);
    }
  }
  if (!opening && !title && !turns.length) return null;

  const last = turns.slice(-MAX_TURNS);
  const lt = last.at(-1);
  // Only the last turn can carry a turn_ended; one without it is still running
  // while the app says so, or waits on a prompt mid-turn (a killed CLI leaves
  // none at all, and its window goes idle).
  const running = !endedAs && (entry.activity?.state === "running" || entry.activity?.state === "waiting");
  const sum = lt && {
    startMs: lt.trig?.ms ?? NaN, endMs: running ? NaN : mtimeMs, lastMs: mtimeMs, final: lt.final,
    error: endedAs?.status === "error" ? endedAs.error || "the turn failed" : null,
    interrupted: endedAs?.status === "aborted", ended: !running, pendingWf: 0,
  };
  const wts = [...new Set(otherCwds)].slice(-3);
  const header = [
    `WINDOW: Cursor agent session in ${dirLabel(entry.cwd)} (branch ?${wts.length ? `; commands also ran in ${wts.join(", ")}` : ""})`,
    `STARTED: ${rel(tsMs(entry.createdAt), now)}`,
    `TOPIC (Cursor's auto title): ${safe(title || "(none)", 120)}`,
    `STATE: ${stateLine(sum, now)} [app: ${appState(entry)}]`,
  ];
  const asks = turns.filter((t) => t.trig?.kind === "human").map((t) => [t.trig.ms, t.trig.text]);
  if (opening && asks.length && oneline(asks[0][1]) === oneline(opening.text)) asks.shift();
  const turnBlocks = last.map((t, i) => {
    const isLast = i === last.length - 1;
    const interrupted = isLast && endedAs?.status === "aborted";
    const label = !t.trig ? "(turn began before the read window)"
      : t.trig.kind === "task" ? "background task finished" : `the user: ${safe(t.trig.text, 160)}`;
    const error = isLast && sum.error;
    return [
      `* Turn [${rel(t.trig?.ms, now)}] ${label}${interrupted ? " (interrupted)" : ""}`,
      stepsLine(t.steps),
      error ? `  error: ${safe(error, 200)}`
        : t.final ? `  reply: ${safeHead(t.final, 400)}`
          : interrupted ? "  reply: (none: interrupted)" : "  reply: (none yet)",
    ];
  });
  return {
    header,
    opening: opening ? `OPENING ASK (${rel(opening.ms, now)}): ${safe(opening.text, 350)}` : null,
    recap: null,
    asks: askLines(asks, now),
    turns: turnBlocks,
    footer: truncated ? ["(read window: last 1 MB of transcript)"] : [],
    semantic: [turns.length, lt?.trig?.text ?? null, lt?.steps.length ?? 0, lt?.final ?? null, endedAs?.status ?? null, running, title],
  };
}

// --------------------------------------------------------------------- API
// The change key stored with a description: the transcript's size and mtime.
// window-description.js compares it synchronously (fs.statSync) to tell
// whether an on-demand ask has anything new to describe.
export function transcriptStatKey(provider, sessionId, st) {
  return `${provider}:${sessionId}:${st.size}:${Math.trunc(st.mtimeMs)}`;
}

// entry: { provider: "claude"|"codex"|"cursor", sessionId, transcriptPath
// (already re-trusted by the caller via agent-resume's trustedAgentTranscriptPath,
// or trustedCursorDescribeFiles for Cursor's JSONL), metaPath (Cursor's trusted
// meta.json, for the title), cwd, createdAt (ISO), activity: {state, updatedAt} }.
// prev: { statKey, semanticKey } stored with the last description, or null.
// seedHistory: the window has no history yet, so a Claude digest carries the
// compaction seed (EARLIER IN SESSION); it never changes the keys.
// Resolves to null (unsupported provider, missing/unreadable file, nothing to
// describe) | { skip: "unchanged", statKey, semanticKey } | { text, statKey,
// semanticKey }. semanticKey is a 16-hex hash, safe to persist.
export async function buildWindowDigest(entry, { now = Date.now(), prev = null, codexIndexPath, seedHistory = false } = {}) {
  const provider = entry?.provider;
  if (!Object.hasOwn(HEAD_BYTES, provider)) return null;
  const filePath = entry.transcriptPath;
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return null;
  if (typeof entry.sessionId !== "string" || !entry.sessionId) return null;
  let st;
  try {
    st = await fs.stat(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const statKey = transcriptStatKey(provider, entry.sessionId, st);
  if (prev?.statKey === statKey) return { skip: "unchanged", statKey, semanticKey: prev.semanticKey ?? null };
  let read;
  try {
    read = await readTranscript(filePath, st.size, HEAD_BYTES[provider]);
  } catch {
    return null;
  }
  const ctx = { ...read, entry, now, seedHistory: seedHistory === true };
  const d = provider === "claude" ? claudeDigest(ctx)
    : provider === "cursor" ? cursorDigest({ ...ctx, title: await cursorMetaTitle(entry.metaPath), mtimeMs: st.mtimeMs })
      : codexDigest({ ...ctx, threadName: await codexThreadName(codexIndexPath || defaultCodexIndexPath(), entry.sessionId) });
  if (!d) return null;
  const semanticKey = createHash("sha256")
    .update(JSON.stringify([DIGEST_VERSION, provider, entry.sessionId, ...d.semantic]))
    .digest("hex")
    .slice(0, 16);
  if (prev?.semanticKey === semanticKey) return { skip: "unchanged", statKey, semanticKey };
  return { text: compose(d), statKey, semanticKey };
}

// The agent's own name for the session: Claude's agent-name or ai-title (Claude
// Code writes it with one small model call after the first prompt, then
// re-appends it through the file, so a bounded head + tail finds it), Codex's
// thread name (session_index.jsonl), Cursor's chat title (meta.json). Free, and
// written once: it never follows a change of topic. entry: { provider,
// sessionId, transcriptPath (Claude) or metaPath (Cursor), already re-trusted }. prevKey is the source's key from the last look: an
// unchanged source resolves without a read. Resolves to null (no readable
// source) | { title: redacted one line or null, key, unchanged? }.
const TITLE_HEAD_BYTES = 128 * 1024;
const TITLE_TAIL_BYTES = 256 * 1024;
const TITLE_MAX = 80;

function claudeTitleIn(recs) {
  let aiTitle = null;
  let agentName = null;
  for (const r of recs) {
    if (r.type === "ai-title" && typeof r.aiTitle === "string" && r.aiTitle.trim()) aiTitle = r.aiTitle;
    else if (r.type === "agent-name" && typeof r.agentName === "string" && r.agentName.trim()) agentName = r.agentName;
  }
  return agentName || aiTitle; // Claude's own order: a launch-time name wins
}

async function claudeTitle(filePath, size) {
  if (!size) return null;
  const fh = await fs.open(filePath, "r");
  try {
    if (size <= TITLE_HEAD_BYTES + TITLE_TAIL_BYTES) {
      return claudeTitleIn(parseLines(await readAt(fh, 0, size), { skipLeading: false }));
    }
    return claudeTitleIn(await readTailRecords(fh, size, TITLE_TAIL_BYTES)) ||
      claudeTitleIn(parseLines(await readAt(fh, 0, TITLE_HEAD_BYTES), { skipLeading: false }));
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function readAgentTitle(entry, { prevKey = null, codexIndexPath } = {}) {
  const provider = entry?.provider;
  if (typeof entry?.sessionId !== "string" || !entry.sessionId) return null;
  const filePath = provider === "codex" ? codexIndexPath || defaultCodexIndexPath()
    : provider === "claude" ? entry.transcriptPath : provider === "cursor" ? entry.metaPath : null;
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return null;
  let st;
  try {
    st = await fs.stat(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const key = `${st.size}:${Math.trunc(st.mtimeMs)}`;
  if (prevKey === key) return { title: null, key, unchanged: true };
  let raw;
  try {
    raw = provider === "codex" ? await codexThreadName(filePath, entry.sessionId)
      : provider === "cursor" ? await cursorMetaTitle(filePath) : await claudeTitle(filePath, st.size);
  } catch {
    return null;
  }
  const title = typeof raw === "string" ? safe(raw, TITLE_MAX) : "";
  return { title: title || null, key };
}
