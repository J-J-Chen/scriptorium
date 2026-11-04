// agent-activity-lib.js — agent busy/waiting output heuristics, shared by
// server.js and scripts/probe-ai-activity.mjs. Pure: classify a chunk of an
// agent's live TUI output as "actively working" (busy → running) or "paused for
// the user" (waiting). Kept in one place so the regexes can be unit-tested
// against real transcript samples without standing up the terminal backend.
//
// WHY THIS EXISTS / the 2026-06-26 gap: coding agents render DIFFERENT busy
// indicators depending on what they're doing. A single foreground turn shows
// "esc to interrupt"; a turn fanning out SUBAGENTS or blocked on a background
// WORKFLOW replaces that hint with a progress line —
//   "✻ Cogitating… 3/4 agents done · 35m 50s · ↓ 215.5k tokens"
//   "✻ Waiting for 1 dynamic workflow to finish"
// — and NEVER prints "esc to interrupt". Matching only the latter left long
// subagent/workflow turns stuck at "idle" (no activity color, no sleep
// inhibition, no completion) for their whole duration. The subagent runs are
// exactly the sessions a user kicks off and walks away from, so they're the
// ones that most need the indicator.
//
// Terminal activity timestamps are also durable hot-event episode tokens. Make
// them strictly monotonic even when two hook transitions share one wall-clock
// millisecond, or the later transition is indistinguishable from a replay.
export function nextAgentActivityTimestampMs(previousUpdatedAt, wallNowMs) {
  const previousMs = Date.parse(String(previousUpdatedAt || ""));
  const currentMs = Number(wallNowMs);
  return Math.max(
    Number.isFinite(currentMs) ? currentMs : Date.now(),
    Number.isFinite(previousMs) ? previousMs + 1 : 0,
  );
}

// Each BUSY pattern is shaped like a real, agent-specific status token, NOT a
// bare word that shows up in ordinary prose/tool output. In particular we do
// NOT key on the lone "Nk tokens" token meter: Claude prints it in the idle
// input-box footer too (seen in 18/30 live transcripts), so it would spin idle
// sessions to "running". "N/M agents done" appears ONLY in the active subagent
// status line (2/30, both genuinely working).
//
// Shared vocabulary (single source used by BOTH the raw-output heuristics here
// and the mirror-footer classifier far below). The interrupt regex deliberately
// has NO \b: on the RAW path the hint is often color-wrapped, so an SGR escape
// ending in "m" butts right up against the first letter (the same reason the
// subagent pattern below omits a leading \b). BACKGROUND_AGENTS_WAIT is the exact
// "waiting for N background agents to finish" TUI phrase.
const AGENT_INTERRUPT = /esc to interrupt|ctrl[\s+-]*c to (?:interrupt|stop|cancel|quit)/i;
const BACKGROUND_AGENTS_WAIT = /\bwaiting for \d+ background agents? to finish\b/i;
export const AI_BUSY_PATTERNS = [
  AGENT_INTERRUPT,
  // Subagent fan-out status line: "3/4 agents done · 35m 50s · ↓ 215k tokens".
  // The " · <elapsed>" suffix is REQUIRED: the bare phrase "3/4 agents done"
  // shows up in ordinary prose (an agent — or this very debugging session —
  // narrating subagent progress) and would falsely pin the tab green forever,
  // because once "running" any later output re-arms the finish timer. The live
  // TUI footer always appends the elapsed timer and is repainted in place +
  // cleared when the turn ends, so the suffixed form only appears while actually
  // working. No leading \b: the count is color-wrapped, so an SGR escape ending
  // in "m" butts right up against the first digit ("…153m3/4 agents done").
  /\d+\/\d+ (?:sub)?agents? done · \d+\s*[hms]\b/i,
  // Blocked on a background workflow it launched (Claude /workflows). Require the
  // full "to finish" phrasing so it doesn't catch generic "waiting for …" prose.
  /\bwaiting for \d+ (?:dynamic )?workflows? to finish\b/i,
  // Claude's current async Agent tool uses this footer instead of the older
  // background_tasks/workflow wording. Keep the full TUI phrase: a bare
  // "background agent" mention is ordinary assistant prose.
  BACKGROUND_AGENTS_WAIT,
];

// Genuine interactive prompts only. The previous set matched bare words
// (allow/permission/approve/…) that show up constantly in ordinary prose and
// tool output, which is what flipped busy tabs to "waiting for input". Each
// pattern here is shaped like a real question or yes/no menu.
export const AI_WAITING_PATTERNS = [
  /\bwaiting for (your )?(input|response|approval|confirmation)\b/i,
  /\bdo you want to (proceed|continue|allow|run|create|make|trust|overwrite)\b/i,
  /\ballow\b[^\n]{0,40}\bto run\b/i,
  /\bpress enter to\b/i,
  /\bare you sure\b[^?]{0,40}\?/i,
  /\(y\/n\)/i,
  /\[y\/n\]/i,
  /\byes\s*\/\s*no\b/i,
  /❯\s*1\.\s*(yes|allow|approve)\b/i,
  /\b1\.\s*yes\b[\s\S]{0,80}\b2\.\s*no\b/i,
];

export function isAgentBusyOutput(data) {
  return AI_BUSY_PATTERNS.some((pattern) => pattern.test(data));
}

// This busy shape needs stronger state-machine semantics than an ordinary
// spinner: the parent is intentionally parked until a child wakes it, so the
// quiet/dead-man completion timer must be held rather than merely re-armed.
// Shared by raw-output fallback and the mirror-footer path.
export function isAgentBackgroundWaitOutput(data) {
  return BACKGROUND_AGENTS_WAIT.test(String(data || ""));
}

export function isAgentWaitingOutput(data) {
  return AI_WAITING_PATTERNS.some((pattern) => pattern.test(data));
}

export function agentKindFromExecutable(name) {
  const base = String(name || "").split("/").pop() || "";
  if (base === "claude" || base === "codex") return base;
  // Cursor CLI ships as `agent` / `cursor-agent` (symlink) and the versioned
  // `cursor-agent-sea` binary. Do not treat `cursor-agent-worker-sea` as a
  // provider — that is a child worker, not the interactive session.
  if (base === "cursor-agent" || base === "cursor-agent-sea" || base === "agent") {
    return "cursor";
  }
  return null;
}

export function isRecognizedAgentKind(kind) {
  return kind === "claude" || kind === "codex" || kind === "cursor";
}

export function isHookCapableAgentKind(kind) {
  return isRecognizedAgentKind(kind);
}

// The hook-signal health of a terminal's foreground agent run
// (terminalSummary's signalHealth, phase 3 increment 3.23): null with no
// hook-capable agent in the foreground; {state: "seen"} once a hook signal
// arrived for this run; {state: "missing", since} once the long fallback
// window (AI_FINISH_FALLBACK_MS, 120 s) ran out with none, so the run finishes
// turns by the quiet-timer heuristic (agent-activity.js scheduleAiWorkFinished:
// hooks not wired, or an agent build that no longer fires them); otherwise
// {state: "awaiting"} (hooks expected, none yet).
export function agentSignalHealth(session) {
  if (!isHookCapableAgentKind(session?.aiSession?.kind)) return null;
  if (session.aiSignalSeen) return { state: "seen" };
  if (Number.isFinite(session.aiSignalMissingAt)) {
    return { state: "missing", since: new Date(session.aiSignalMissingAt).toISOString() };
  }
  return { state: "awaiting" };
}

// The prefixes a command line may run an agent through (phase 3 increment
// 3.24): `env` (its options and NAME=value pairs), `command` and `exec` (their
// options) and `npx` (its options; the agents' npm packages name their bins),
// in any order, after the line's own NAME=value pairs.
const PREFIX_OPTIONS_WITH_VALUE = {
  env: new Set(["-u", "--unset", "-P", "-C", "--chdir"]),
  command: new Set(),
  exec: new Set(["-a"]),
  npx: new Set(["-p", "--package", "--registry", "--cache", "--userconfig", "-w", "--workspace"]),
};
// Options after which the rest is a string the prefix itself parses, or a
// lookup that runs nothing: no executable.
const PREFIX_OPTIONS_NO_COMMAND = {
  env: new Set(["-S", "--split-string"]),
  command: new Set(["-v", "-V"]),
  exec: new Set(),
  npx: new Set(["-c", "--call"]),
};
const NPX_AGENT_PACKAGES = [
  [/^@anthropic-ai\/claude-code(?:@\S*)?$/, "claude"],
  [/^@openai\/codex(?:@\S*)?$/, "codex"],
];

// The executable a command line runs and its index in commandWords, past the
// prefixes above. {index, executable}; executable is "" when the line runs
// nothing a prefix lets this name (a bare `env`, `command -v x`, `npx -c …`).
// A clustered short option (`command -pv`) reads letter by letter, the first
// letter that takes a value taking the rest of the word, or the next word when
// it is last.
function commandHead(commandWords) {
  let index = 0;
  let viaNpx = false;
  while (index < commandWords.length) {
    const word = commandWords[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index += 1;
      continue;
    }
    if (!Object.hasOwn(PREFIX_OPTIONS_WITH_VALUE, word)) break;
    const withValue = PREFIX_OPTIONS_WITH_VALUE[word];
    const noCommand = PREFIX_OPTIONS_NO_COMMAND[word];
    viaNpx = word === "npx";
    index += 1;
    while (index < commandWords.length && commandWords[index].startsWith("-")) {
      const option = commandWords[index];
      index += 1;
      if (option === "--") break;
      const name = option.includes("=") ? option.slice(0, option.indexOf("=")) : option;
      const flags = /^-[A-Za-z]{2,}$/.test(option) ? [...option.slice(1)].map((letter) => `-${letter}`) : [name];
      for (const [position, flag] of flags.entries()) {
        if (noCommand.has(flag)) return { index: commandWords.length, executable: "" };
        if (!withValue.has(flag)) continue;
        if (position === flags.length - 1 && name === option) index += 1;
        break;
      }
    }
  }
  const word = commandWords[index] || "";
  const npxAgent = viaNpx ? NPX_AGENT_PACKAGES.find(([pattern]) => pattern.test(word))?.[1] : null;
  return { index, executable: npxAgent || word };
}

export function classifyAiCommand(command) {
  return agentKindFromExecutable(commandHead(shellCommandWords(command)).executable);
}

// The shell's command markers (scripts/shims/zshrc.sh __rv_preexec), each an
// OSC 777 `rv;` body: `preexec2;<token>;<line as typed>`, the token-less
// `preexec;<line>` of older shells, and since phase 3 increment 3.24
// `cmd3;<token>;<line with aliases expanded>` right after the preexec2. Each
// line runs to the end of the body. -> {type: "preexec" | "cmd3",
// invocationToken (raw; null for preexec;), command} | null.
export function parseShellCommandMarker(marker) {
  const value = String(marker || "");
  if (value.startsWith("preexec;")) {
    return { type: "preexec", invocationToken: null, command: value.slice("preexec;".length) };
  }
  for (const [prefix, type] of [["preexec2;", "preexec"], ["cmd3;", "cmd3"]]) {
    if (!value.startsWith(prefix)) continue;
    const body = value.slice(prefix.length);
    const separator = body.indexOf(";");
    if (separator < 0) return null;
    return { type, invocationToken: body.slice(0, separator), command: body.slice(separator + 1) };
  }
  return null;
}

// The agent a cmd3 marker adds to the preexec it follows (both parsed above):
// the expanded line's kind when the typed line named none (an alias such as
// `cc='claude --model opus'`) and both carry the same token. null otherwise: a
// different or missing token (a stray marker, an older shell's preexec), a
// typed line that already named an agent (it stays authoritative, so an alias
// of `claude` to a wrapper script keeps it detected), or an expanded line that
// names none either. preexec: {invocationToken, kind}.
export function cmd3AgentKind(preexec, cmd3) {
  if (!preexec?.invocationToken || preexec.invocationToken !== cmd3?.invocationToken) return null;
  if (preexec.kind) return null;
  return classifyAiCommand(cmd3.command);
}

// Admin / picker invocations must not promote a tab to "running". Cursor's
// CLI exposes more of these than Claude/Codex (`mcp`, `models`, `login`, …).
const AGENT_NON_WORK_SUBCOMMANDS =
  /^(resume|continue|login|logout|auth|config|mcp|plugin|worker|status|whoami|models|bedrock|about|update|help|ls|persist|create-chat|generate-rule|rule|install-shell-integration|uninstall-shell-integration)\b/;

export function aiCommandStartsWork(command, kind) {
  if (!isRecognizedAgentKind(kind)) return false;
  const commandWords = shellCommandWords(command);
  const head = commandHead(commandWords);
  if (agentKindFromExecutable(head.executable) !== kind) return false;
  const args = commandWords.slice(head.index + 1);
  if (!args.length) return false;
  if (isOneShotAgentCommand(command, kind)) return true;
  const withoutOptions = args
    .join(" ")
    .replace(/(?:^|\s)--?[A-Za-z0-9][A-Za-z0-9-]*(?:[= ]\S+)?/g, " ")
    .trim();
  return withoutOptions.length > 0 && !AGENT_NON_WORK_SUBCOMMANDS.test(withoutOptions);
}

// The words of a line's first command: up to the first unquoted list or
// pipeline operator (`;`, `&`, `|` or a newline, which is how zsh's expanded
// line separates a `;` list), so the commands after an agent never read as its
// arguments (`claude; make`, an alias's `claude --model opus && make`). A
// backslash-newline (CR LF through the pty) continues the line.
function shellCommandWords(value) {
  const words = [];
  let word = "";
  let quote = null;
  let escaped = false;
  let active = false;
  for (const char of String(value || "").replace(/\\\r?\n/g, "")) {
    if (!escaped && !quote && /[;&|\n]/.test(char)) break;
    if (escaped) {
      word += char;
      escaped = false;
      active = true;
    } else if (char === "\\" && quote !== "'") {
      escaped = true;
      active = true;
    } else if (quote) {
      if (char === quote) quote = null;
      else word += char;
      active = true;
    } else if (char === "'" || char === '"') {
      quote = char;
      active = true;
    } else if (/\s/.test(char)) {
      if (active) {
        words.push(word);
        word = "";
        active = false;
      }
    } else {
      word += char;
      active = true;
    }
  }
  if (escaped) word += "\\";
  if (active) words.push(word);
  return words;
}

// Non-interactive agent invocations return to zsh immediately after their Stop
// hook. Their completion must be applied synchronously rather than held for the
// TUI footer recheck used by interactive sessions. Find Codex's first positional
// token after its global options (option-prefixed `codex -m … exec` is valid),
// and tokenize quotes so prompt prose mentioning "exec" / "--print" is not
// mistaken for a subcommand/flag.
export function isOneShotAgentCommand(command, kind) {
  if (!isRecognizedAgentKind(kind)) return false;
  const commandWords = shellCommandWords(command);
  const head = commandHead(commandWords);
  // Match the actual executable token (including path/alias forms), never a
  // CODEX_HOME/path value that merely contains the provider name.
  if (agentKindFromExecutable(head.executable) !== kind) return false;
  const words = commandWords.slice(head.index + 1);
  if (kind === "claude" || kind === "cursor") {
    return words.some((word) => word === "-p" || word === "--print" || word.startsWith("--print="));
  }

  const optionsWithValue = new Set([
    "-c", "--config", "--enable", "--disable", "--remote",
    "--remote-auth-token-env", "-i", "--image", "-m", "--model",
    "--local-provider", "-p", "--profile", "-s", "--sandbox", "-C",
    "--cd", "--add-dir", "-a", "--ask-for-approval",
  ]);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === "--") return false;
    if (word.startsWith("-")) {
      if (optionsWithValue.has(word) && i + 1 < words.length) i += 1;
      continue;
    }
    return ["exec", "e", "run", "review"].includes(word);
  }
  return false;
}

// A Stop hook means the agent yielded the turn, but yielding is not always
// completion: the final assistant message can explicitly ask the user to make a
// decision or perform an unblock. Claude and Codex both include that text as
// `last_assistant_message` in their Stop payloads. Keep this classifier pure so
// the hook boundary can choose waiting vs done before it creates an OS alert.
//
// Deliberately inspect only the message edges and require direct request
// language. Agent replies routinely discuss questions, confirmations, and user
// input in their body; matching those words anywhere would turn ordinary
// completions yellow.
// Fenced/inline code is removed so a quoted prompt or test name cannot decide
// the terminal state.
const AGENT_MESSAGE_DEPENDENCY_PATTERNS = [
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?I (?:still )?need your (?:input|approval|confirmation|decision|choice|answer|go-ahead|call)(?=\s*(?:[.:;?!]|on\b|about\b|before\b|to\b|$))/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?before (?:I|we) can (?:continue|proceed|start|implement|finish|complete)\b[^,\n]{0,180},\s*(?:I|we) need your (?:input|approval|confirmation|decision|choice|answer|go-ahead|call)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?I (?:still )?need you to (?:approve|confirm|choose|clarify|decide|select|provide|paste|send|attach|run|open|authorize|review|answer|finish|complete|sign in|log in|re-?authenticate)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:one|two|three|\d+|a (?:few|couple of)) (?:things?|decisions?|answers?) I need from you\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?I(?:['’]m| am) paus(?:ed|ing) (?:here )?(?:for|until) your (?:approval|confirmation|decision|input|go-ahead|response)\b/im,
  /(?:^|[.!?]\s+|\n|;\s+)\s*(?:[-*]\s*)?I(?:['’]m| am) (?:still )?holding (?:here )?(?:on|for) your (?:input|approval|confirmation|decision|choice|answer|go-ahead|call|response)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:I(?:['’]m| am)|we(?:['’]re| are)) (?:currently |still )?(?:blocked|stuck|waiting) (?:on|for) (?:you|your)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:I|we) (?:can(?:not|['’]t)|(?:am|are) unable to) (?:continue|proceed|start|implement|finish|complete)\b[^.!?\n]{0,180}\b(?:without|until)\b[^.!?\n]{0,180}\b(?:you|your|approval|confirmation|decision|input|access|credentials|auth)\b/im,
];

const AGENT_MESSAGE_DIRECT_REQUEST_PATTERNS = [
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?please (?:approve|attach|authorize|authenticate|choose|clarify|confirm|complete|decide|enter|finish|log in|open|paste|pick|provide|re-?authenticate|reply|respond|run|select|send|share|sign in|visit)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?please (?:let me know|tell me)\s+(?:now|when|once|which|whether|what|how)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:can|could) you (?:please )?(?:approve|attach|authorize|choose|clarify|confirm|decide|provide|paste|pick|reply|respond|review|run|select|send|share|tell me)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:awaiting|waiting for) your (?:approval|confirmation|decision|input|go-ahead|response)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:still )?(?:blocked|stuck|waiting) (?:on|for) (?:you|your)\b/im,
];

const AGENT_MESSAGE_CLOSING_REQUEST_PATTERNS = [
  // Bare imperatives are safe only at the close and when coupled to the agent's
  // next action; report/runbook bullets like "Confirm TTL" stay completions.
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:confirm|choose|select|pick)\b[^.!?\n]{0,160}\b(?:and|so|before)\s+(?:I(?:['’]ll| will)|we(?:['’]ll| will)|I can|we can)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:reply|respond)\s+(?:to|with|when|once)\b/im,
  /(?:^|[.!?]\s+|\n|,\s+)\s*(?:say so|let me know|tell me)\s+(?:now|when|once|which|whether|what|how)\b/im,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:apply|accept|approve) (?:this|the) (?:fix|change|plan|approach)\?\s*$/i,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:should I|what should I|do you want me to|would you like me to|would you prefer (?:that )?I|are you (?:okay|ok) with)\b[^?\n]{0,240}\?\s*$/i,
  /(?:^|[.!?]\s+|\n)\s*(?:[-*]\s*)?(?:which|what)\b[^?\n]{0,240}\?\s*$/i,
];

function stripAgentMessageExamples(message) {
  const lines = String(message || "").split("\n");
  let fence = null;
  return lines
    .map((line) => {
      const fenceLine = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      const marker = fenceLine?.[1] || "";
      if (marker) {
        if (!fence) {
          fence = { char: marker[0], length: marker.length };
        } else if (
          marker[0] === fence.char &&
          marker.length >= fence.length &&
          /^\s*$/.test(fenceLine[2])
        ) {
          fence = null;
        }
        return "";
      }
      if (fence || /^\s*>/.test(line)) return "";
      return line;
    })
    .join("\n")
    .replace(/(`+)([\s\S]*?)\1/g, " ");
}

export function agentMessageRequestsInput(message) {
  const text = stripAgentMessageExamples(message);
  const ending = text.slice(-1600).trim();
  if (!ending) return false;

  // A conclusive no-action ending outranks request-like wording quoted earlier
  // in the message.
  if (
    /\b(?:no (?:further )?(?:input|response|action)(?: from you)? (?:is )?(?:needed|required)|nothing (?:else|further) (?:is )?(?:needed|required))\b[.!]*$/i.test(
      ending,
    )
  ) {
    return false;
  }

  // Real agent finals can put the unblock first and then append several thousand
  // characters of analysis. Strong first-person dependencies inspect bounded
  // head+tail context. Direct requests inspect only the first/last prose
  // paragraphs, and bare decision questions only the close; this keeps advice
  // inside a completed technical report from turning the terminal yellow.
  const dependencyContext =
    text.length <= 3200 ? text.trim() : `${text.slice(0, 1600)}\n${text.slice(-1600)}`.trim();
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const first = paragraphs[0] || "";
  const last = paragraphs.at(-1) || "";
  const edgeContext =
    first === last ? first : `${first.slice(0, 1600)}\n${last.slice(-1600)}`;

  return (
    AGENT_MESSAGE_DEPENDENCY_PATTERNS.some((pattern) => pattern.test(dependencyContext)) ||
    AGENT_MESSAGE_DIRECT_REQUEST_PATTERNS.some((pattern) => pattern.test(edgeContext)) ||
    AGENT_MESSAGE_CLOSING_REQUEST_PATTERNS.some((pattern) => pattern.test(last))
  );
}

// A root Stop can be a phase boundary rather than completion: both agents can
// yield after launching child work and explicitly say they are parked until it
// finishes. Current Claude no longer reliably includes those children in
// `background_tasks`, while Codex has no equivalent payload field, so preserve
// the provider's own final-message evidence. Restrict this to the message CLOSE
// and present-tense orchestration language; historical discussion and examples
// elsewhere in a completed report must not suppress its completion.
export function agentMessageIndicatesBackgroundWork(message) {
  const text = stripAgentMessageExamples(message);
  const ending = text.slice(-1600).trim();
  if (!ending) return false;

  return [
    /(?:^|\n)\s*(?:[-*•]\s*)?(?:(?:I(?:['’]m| am)|we(?:['’]re| are))\s+)?(?:still\s+)?waiting (?:for|on) (?:the\s+)?(?:remaining\s+)?(?:\d+\s+)?(?:background\s+|sub-?)?agents? (?:to finish|to complete|to return|to report back)[.!…\s]*$/i,
    /(?:^|\n)\s*(?:[-*•]\s*)?(?:the\s+)?(?:remaining\s+)?(?:background\s+|sub-?)?agents? (?:is|are) still (?:running|working)[.!…\s]*$/i,
    /(?:^|\n)\s*(?:[-*•]\s*)?(?:the\s+)?(?:research\s+|background\s+)?(?:worker|agent|subagent)s? (?:is|are) (?:still\s+)?running in the background\b[\s\S]{0,240}\bI(?:['’]ll| will) (?:continue|notify|report back|resume)\b[\s\S]*$/i,
  ].some((pattern) => pattern.test(ending));
}

// The two classifiers above read English phrasing only. Every Stop site (the
// /signal route and agent-signal.js classifyAgentSignal) reads them through
// these, with the configured classifier (config.js AGENT_STOP_CLASSIFIER):
// "english" (the default) runs them; "off" reads no final text, so neither
// ever answers true and the hook payload, the screen and the process exit
// decide waiting/running.
export function stopTextRequestsInput(message, classifier = "english") {
  return classifier !== "off" && agentMessageRequestsInput(message);
}

export function stopTextIndicatesBackgroundWork(message, classifier = "english") {
  return classifier !== "off" && agentMessageIndicatesBackgroundWork(message);
}

// Claude's Stop hook includes a snapshot of background tasks. In practice that
// snapshot can retain a task which the root transcript has already recorded as
// completed/failed -- or even an orphan from a prior provider-process epoch.
// Exact launch records distinguish current work from those phantom IDs. Absence
// counts only when the caller proves the supplied Stop-fenced transcript covers
// the current provider epoch; a truncated/unknown prefix remains fail-closed.
// The Stop boundary also prevents a task which finishes later from
// retroactively turning an older phase-boundary Stop into a completion.
const CLAUDE_TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "stopped",
  "cancelled",
  "canceled",
]);

function cleanClaudeTaskId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return /^[A-Za-z0-9_-]{1,256}$/.test(id) ? id : null;
}

function cleanClaudeTaskStatus(value) {
  if (typeof value !== "string") return null;
  const status = value.trim().toLowerCase();
  return status && status.length <= 64 ? status : null;
}

function cleanClaudeSessionId(value) {
  if (typeof value !== "string") return null;
  const sessionId = value.trim().toLowerCase();
  return sessionId && sessionId.length <= 256 ? sessionId : null;
}

function queueTaskNotification(record, expectedSessionId) {
  if (
    record.type !== "queue-operation" ||
    !["enqueue", "remove"].includes(record.operation) ||
    cleanClaudeSessionId(record.sessionId) !== expectedSessionId ||
    typeof record.content !== "string"
  ) {
    return null;
  }
  // queue-operation also carries ordinary queued USER text, including pasted
  // examples. Accept only Claude's complete lifecycle envelope; an incidental
  // <task-id>/<status> pair in prose is not provider evidence.
  const match = record.content.trim().match(
    /^<task-notification>\s*<task-id>([^<]+)<\/task-id>\s*<tool-use-id>([^<]+)<\/tool-use-id>\s*<output-file>([^<]+)<\/output-file>\s*<status>([^<]+)<\/status>\s*<summary>([\s\S]*?)<\/summary>\s*(?:<result>[\s\S]*?<\/result>\s*)?(?:<diagnostics>[\s\S]*?<\/diagnostics>\s*)?(?:<usage>[\s\S]*?<\/usage>\s*)?<\/task-notification>$/i,
  );
  if (!match) return null;
  const id = cleanClaudeTaskId(match[1]);
  const toolUseId = cleanClaudeTaskId(match[2]);
  const outputFile = match[3].trim();
  const status = cleanClaudeTaskStatus(match[4]);
  const summary = match[5].trim();
  if (
    !id ||
    !toolUseId ||
    !summary ||
    !CLAUDE_TERMINAL_TASK_STATUSES.has(status) ||
    !outputFile.endsWith(`/${expectedSessionId}/tasks/${id}.output`)
  ) {
    return null;
  }
  return { id, status };
}

function claudeTerminalTaskEvidence(records, expectedSessionIdRaw) {
  const terminal = new Map();
  const expectedSessionId = cleanClaudeSessionId(expectedSessionIdRaw);
  if (!expectedSessionId) return terminal;
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== "object") continue;

    // Current Claude background Bash/Workflow notifications are XML envelopes
    // inside queue-operation records. Both enqueue and remove may be the sole
    // terminal record (a completed Workflow commonly has only enqueue).
    const queued = queueTaskNotification(record, expectedSessionId);
    if (queued) {
      terminal.set(queued.id, {
        status: queued.status,
        source: "queue-operation",
      });
    }

    // Retain exact support for Claude's structured task lifecycle variants.
    // Deliberately require the named system subtype and its documented status
    // slot instead of scanning arbitrary nested objects for suggestive fields.
    if (
      cleanClaudeSessionId(record.sessionId) === expectedSessionId &&
      record.type === "system" &&
      record.subtype === "task_updated"
    ) {
      const id = cleanClaudeTaskId(record.task_id ?? record.taskId);
      const status = cleanClaudeTaskStatus(record.patch?.status);
      if (id && CLAUDE_TERMINAL_TASK_STATUSES.has(status)) {
        terminal.set(id, { status, source: "task_updated" });
      }
    } else if (
      cleanClaudeSessionId(record.sessionId) === expectedSessionId &&
      record.type === "system" &&
      record.subtype === "task_notification"
    ) {
      const id = cleanClaudeTaskId(record.task_id ?? record.taskId);
      const status = cleanClaudeTaskStatus(record.status);
      if (id && CLAUDE_TERMINAL_TASK_STATUSES.has(status)) {
        terminal.set(id, { status, source: "task_notification" });
      }
    }
  }
  return terminal;
}

function claudeLaunchedTaskEvidence(
  records,
  expectedSessionIdRaw,
  launchEvidenceSinceMs,
) {
  const launched = new Map();
  const unscoped = new Map();
  const priorEpoch = new Map();
  const expectedSessionId = cleanClaudeSessionId(expectedSessionIdRaw);
  const epochStart = Number(launchEvidenceSinceMs);
  const scopeToEpoch =
    launchEvidenceSinceMs != null &&
    Number.isFinite(epochStart) &&
    epochStart >= 0;
  if (!expectedSessionId) return { launched, unscoped, priorEpoch };

  const recordLaunch = (id, source, record) => {
    if (!id) return;
    if (!scopeToEpoch) {
      launched.set(id, { source });
      return;
    }
    const timestampMs = Date.parse(String(record?.timestamp || ""));
    if (!Number.isFinite(timestampMs)) {
      unscoped.set(id, { source });
    } else if (timestampMs >= epochStart) {
      launched.set(id, { source, timestampMs });
    } else {
      priorEpoch.set(id, { source, timestampMs });
    }
  };

  for (const record of Array.isArray(records) ? records : []) {
    if (
      !record ||
      typeof record !== "object" ||
      cleanClaudeSessionId(record.sessionId) !== expectedSessionId
    ) {
      continue;
    }

    // Bash run_in_background and async Workflow/Task launches persist exact,
    // provider-authored IDs in the root tool-result record. Never scan prose:
    // prompts and reports routinely contain copied task IDs.
    const result = record.toolUseResult;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const backgroundTaskId = cleanClaudeTaskId(result.backgroundTaskId);
      recordLaunch(backgroundTaskId, "backgroundTaskId", record);
      if (cleanClaudeTaskStatus(result.status) === "async_launched") {
        const asyncTaskId = cleanClaudeTaskId(
          result.taskId ?? result.task_id ?? result.agentId,
        );
        recordLaunch(asyncTaskId, "async_launched", record);
      }
    }

    // Retain exact support for the structured streaming lifecycle variants.
    if (record.type === "system" && record.subtype === "task_started") {
      const id = cleanClaudeTaskId(record.task_id ?? record.taskId);
      recordLaunch(id, "task_started", record);
    } else if (
      record.type === "system" &&
      record.subtype === "background_tasks_changed" &&
      Array.isArray(record.tasks)
    ) {
      for (const task of record.tasks) {
        const id = cleanClaudeTaskId(task?.task_id ?? task?.taskId ?? task?.id);
        recordLaunch(id, "background_tasks_changed", record);
      }
    }
  }
  return { launched, unscoped, priorEpoch };
}

export function claudeTranscriptCoversProviderEpoch(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.records)) return false;
  if (
    snapshot.truncatedRecord === true ||
    Number(snapshot.malformedRecordCount || 0) > 0 ||
    snapshot.completeBytes !== snapshot.endOffset
  ) {
    return false;
  }
  // Claude can append replayed/historical records whose timestamps move
  // backwards by hours. A tail record older than process birth therefore does
  // NOT prove the omitted byte prefix predates that process. Until a trusted
  // byte offset for provider birth is persisted, absence is authoritative only
  // when this Stop-fenced read starts at byte zero.
  return snapshot.startOffset === 0 && snapshot.truncatedPrefix === false;
}

export function claudeBackgroundTaskEvidence(
  backgroundTasks,
  transcriptRecords,
  expectedSessionId,
  {
    launchEvidenceComplete = false,
    launchEvidenceSinceMs = null,
  } = {},
) {
  const candidates = (Array.isArray(backgroundTasks) ? backgroundTasks : []).filter(
    (task) => task && (task.status === "running" || task.status === "pending"),
  );
  const terminal = claudeTerminalTaskEvidence(
    transcriptRecords,
    expectedSessionId,
  );
  const launchEvidence = claudeLaunchedTaskEvidence(
    transcriptRecords,
    expectedSessionId,
    launchEvidenceSinceMs,
  );
  const disprovedTaskIds = [];
  const launchProvenTaskIds = [];
  const unscopedLaunchTaskIds = [];
  const priorEpochLaunchTaskIds = [];
  const orphanTaskIds = [];
  const unresolvedTaskIds = [];
  let malformedTaskCount = 0;
  for (const task of candidates) {
    const id = cleanClaudeTaskId(task.id);
    if (!id) {
      malformedTaskCount += 1;
      continue;
    }
    if (terminal.has(id)) {
      disprovedTaskIds.push(id);
    } else if (launchEvidence.launched.has(id)) {
      launchProvenTaskIds.push(id);
      unresolvedTaskIds.push(id);
    } else if (launchEvidence.unscoped.has(id)) {
      unscopedLaunchTaskIds.push(id);
      unresolvedTaskIds.push(id);
    } else if (launchEvidenceComplete) {
      orphanTaskIds.push(id);
      if (launchEvidence.priorEpoch.has(id)) {
        priorEpochLaunchTaskIds.push(id);
      }
    } else {
      unresolvedTaskIds.push(id);
    }
  }
  return {
    candidateCount: candidates.length,
    disprovedTaskIds,
    launchProvenTaskIds,
    unscopedLaunchTaskIds,
    priorEpochLaunchTaskIds,
    orphanTaskIds,
    unresolvedTaskIds,
    malformedTaskCount,
    launchEvidenceComplete: launchEvidenceComplete === true,
    allDisproved:
      candidates.length > 0 &&
      disprovedTaskIds.length === candidates.length &&
      malformedTaskCount === 0,
    allStale:
      candidates.length > 0 &&
      disprovedTaskIds.length + orphanTaskIds.length === candidates.length &&
      malformedTaskCount === 0,
  };
}

// --- Screen-FOOTER classifier (the robust path) -----------------------------
// The patterns above scan raw output CHUNKS, which has two flaws the server hit
// in production: (1) the busy phrase can SPLIT across writes (missed), and (2)
// the same phrase in ordinary prose/scrollback (an agent — or a debugging
// session — narrating "3/4 agents done") FALSELY pins the tab busy. The fix is
// to read the live xterm MIRROR's bottom non-blank rows (the footer,
// agentFooterLines) instead: position-scoping means scrollback prose simply
// isn't in view (prose still on screen just above the footer is, and the
// row-positional vetoes below handle it), and the assembled grid is never
// split. classifyAgentFooter() takes that footer text and decides.
//
// What the footer actually shows (catalogued from live Claude Code v2.1.x +
// Codex transcripts):
//   working : animated spinner glyph (✻ ✽ ✢ ✳ ✶) + a gerund ("Thinking…"),
//             OR "N/M agents done · 35m · ↓ 215k tokens" (subagent fan-out),
//             OR "✻ Waiting for 2 background agents to finish",
//             OR (codex/legacy) "• Working (24s · esc to interrupt)".
//   done    : "✻ Worked for 13m 23s" / "✻ Cooked for 3m 16s" / "─ Worked for …"
//             — a spinner is present but the turn is OVER (must NOT read busy).
//   waiting : a real interactive prompt — "❯ 1. Yes", "(y/n)", "Do you want to
//             proceed?", "Enter to select · ↑/↓ to navigate".
//   idle    : the input box — "new task?", "? for shortcuts", "bypass
//             permissions on", "Context 68% left", "… to save 648k tokens".
// Claude cycles its spinner through the Dingbats asterisk/star group
// (✢ U+2722 … ✻ U+273B … ✽ U+273D) — PLUS a plain middle dot '·' (U+00B7)
// between star frames (~1/6 of live paints; verified in raw transcript bytes).
// Missing it made mid-turn samples that landed on a '·' frame fall past busy —
// into "waiting" when prompt-like prose ((y/n), a diff) sat in view. The
// classifier tests per-LINE and anchors the glyph to the line start (the
// status row leads with it), so '·' as a mid-row separator ("Opus · xhigh")
// can't count as a spinner.
const AGENT_SPINNER = /^\s*[✢-✿·]/;
// Done transient: "✻ Worked for 13m 23s" / "❯ Baked for 2m 6s" / "─ Worked for
// …". Claude rotates the verb playfully (Worked/Cooked/Baked/Brewed/…), so match
// any capitalized verb + "for" + an ELAPSED time (with an h/m/s unit). The unit
// is what keeps "Waiting for 2 background agents to finish" (busy) out of this:
// its "for 2" isn't followed by a time unit.
const AGENT_COMPLETED = /\b[A-Z][a-z]+ for \d+\s*[hms]\b/;
const AGENT_GERUND = /[A-Z][a-z]{2,}…/; // "Thinking…" / "Mulling…" / "Cogitating…"
const AGENT_SUBAGENTS = /\d+\/\d+ (?:sub)?agents? (?:done|complete|finished)\b/i;
const AGENT_ELAPSED = /·\s*\d+\s*[hms]\b/; // the status line's "· 35m" / "· 1h 5m" timer
const AGENT_BLOCKED = /\bwaiting for \d+\b[^\n]{0,40}?\b(?:to finish|background agents?)\b/i;
// AGENT_INTERRUPT is defined once near the top (shared with AI_BUSY_PATTERNS).
// The user aborted the turn (Esc in Claude, ctrl-c in codex). Verbatim live
// shapes: "⎿  Interrupted · What should Claude do instead?" and codex's
// "■ Conversation interrupted - tell the model what to do differently.".
// Matters because NO Stop/notify hook fires on a user interrupt — the screen
// transient is the only signal that the run ended, and without it the settle
// timer declares the aborted turn "finished" (a fabricated Work-completed).
const AGENT_INTERRUPTED_ROW =
  /Interrupted · What should|■ Conversation interrupted\b|⎿\s*Interrupted\b/;

// The footer prompt vocabulary IS the raw-output waiting vocabulary
// (AI_WAITING_PATTERNS) plus three footer-only shapes (numbered-choice cursor,
// enter-to-select, arrow-nav). Kept as ONE source so the two paths can't drift.
const AGENT_PROMPT_PATTERNS = [
  ...AI_WAITING_PATTERNS,
  /❯\s*\d+\.\s/, // "❯ 1. Yes" — cursor on a numbered choice
  /\benter to (?:select|confirm|run|send|continue)\b/i,
  /↑\/↓ to (?:navigate|select|cycle)/, // "↑/↓ to navigate"
];

const AGENT_IDLE_PATTERNS = [
  /new task\?/i,
  /\? for shortcuts/i,
  /(?:bypass permissions|accept edits|plan mode)\b/i,
  /shift\+tab to cycle/i,
  /to save\b[^\n]{0,12}tokens/i,
  // "Context 45% Left" / "45% left" — the case-insensitive "N% left" subsumes the
  // narrower "context N% left" (deleted); the i flag is required or "% Left" (the
  // capitalized live form) stops matching.
  /\b\d+% left\b/i,
];

// Cursor CLI v2026+ idle composer. These also appear mid-turn next to
// `ctrl+c to stop`; busy still wins when that hint is on or below this row.
// They MUST NOT share AGENT_IDLE_PATTERNS for the leftover-busy veto:
// Claude's "bypass permissions" chrome sits below a live spinner for the
// whole turn (the 2026-07-01 incident footer).
const AGENT_CURSOR_IDLE_PATTERNS = [
  /\badd a follow-up\b/i,
  /\bplan, search, build anything\b/i,
];

// The footer every screen reader classifies: the viewport's bottom
// `footerRows` NON-BLANK rows, bottom row last. Claude Code (2.1.288) draws
// fullscreen with its input box pinned to the bottom, so a short conversation
// in a tall pane leaves a blank gap between the latest message and the box. In
// the 2026-10-13 `ci` capture (330x89) the parked root's "✻ Waiting for 1
// dynamic workflow to finish" sat 50 rows above the box: a window of the
// bottom 12 rows held only the box, read "idle", and a restart's
// running->idle downgrade was never re-promoted while the workflow ran. Blank
// rows carry nothing, so skipping them keeps the window on the same content a
// screen without the gap shows; the classifier and its vetoes are per row.
export function agentFooterLines(lines, footerRows = Infinity) {
  const rows = Array.isArray(lines) ? lines : String(lines || "").split("\n");
  return agentFooterRowIndexes(rows, footerRows).map((i) => rows[i]);
}

function agentFooterRowIndexes(rows, footerRows) {
  const indexes = [];
  for (let i = rows.length - 1; i >= 0 && indexes.length < footerRows; i -= 1) {
    if (String(rows[i] ?? "").trim()) indexes.push(i);
  }
  return indexes.reverse();
}

// The footer of a mirror read (terminal-screen.js readViewport). A read of a
// frame mid-repaint (agentViewMidFrame) keeps the bottom rows as they are:
// skipping blank rows would climb through the rows just cleared to stale
// history (a previous turn's "■ Conversation interrupted" or "Waiting for 2
// background agents" row; 19 of 27 wrong reads in the 2026-10-13 replays).
export function agentViewFooterLines(view, footerRows) {
  const lines = Array.isArray(view?.lines) ? view.lines : [];
  return agentViewMidFrame(view) ? lines.slice(-footerRows) : agentFooterLines(lines, footerRows);
}

// True when a mirror read caught a frame mid-repaint, its bottom rows cleared
// and not drawn again yet. Claude and Codex paint a frame inside a DEC 2026
// synchronized update when the terminal answers their XTVERSION query, so a
// read inside an open one (`view.syncOutput`) is mid-frame. Without one (about
// a third of the 2026-10 Claude launches: the browser forwards that answer
// only while a viewer is in edit mode) a fullscreen (alternate-buffer) frame
// painted top-down shows blank rows under its cursor, which sits right after
// the text just painted (mid-row) or on a row below it. A whole frame parks
// the cursor in its input box or composer, ABOVE the status rows below it
// (Claude Code 2.1.288, Codex), even when the frame leaves blank rows at the
// bottom; a dialog's sits inside the dialog. Claude ends each update by moving
// to the start of its frame's last row before the input caret, so the cursor
// at the start of the last painted row is a whole frame too.
export function agentViewMidFrame(view) {
  if (view?.syncOutput) return true;
  const lines = Array.isArray(view?.lines) ? view.lines : [];
  if (view?.alt !== true || !Number.isInteger(view.cursorRow) || String(lines.at(-1) ?? "").trim()) {
    return false;
  }
  let lastPainted = lines.length - 1;
  while (lastPainted >= 0 && !String(lines[lastPainted] ?? "").trim()) lastPainted -= 1;
  return view.cursorRow > lastPainted || (view.cursorRow === lastPainted && view.cursorCol > 0);
}

// Classify the agent's footer (agentFooterLines, joined to text):
// "busy" | "background" | "waiting" | "idle" | "unknown". "background" is
// still busy, but tells the server to HOLD its completion dead-man while the
// root is deliberately parked on child agents. The server otherwise drives the
// SAME state machine the raw path did; "unknown" (non-TUI streaming / an
// unrecognized UI) preserves the run-liveness fallback rather than forcing a
// settle.
export function classifyAgentFooter(footerText) {
  const t = String(footerText || "");
  if (!t.trim()) return "unknown";

  // Busy needs a LIVE working signal. The spinner gates the prose-collidable
  // "thinking"/"agents done" phrases (a narration of them in view has no live
  // spinner); interrupt/blocked/elapsed-suffixed status are footer-specific
  // enough to stand alone. The completed transient vetoes busy — but ROW-
  // POSITIONALLY, not anywhere-in-footer: the live status line is the BOTTOM-
  // MOST status row, and the previous turn's "✻ Brewed for 1m 54s" routinely
  // lingers a few rows above it for a new turn's whole thinking phase (nothing
  // scrolls). An anywhere match read every such turn as idle (never busy), so
  // an input-promoted "running" never saw the evidence it needed to settle —
  // the 2026-07-01 pinned-green workspace. A completed row AT or BELOW the
  // last busy row still wins ("✻ Worked for 35m · 6/6 agents done" is over).
  //
  // A prompt row ABOVE Claude's own input box is history: Claude Code
  // (2.1.288) hides the box while any dialog is up, so with the box in view
  // nothing above it is waiting on the user (prose "still waiting for
  // approval", a prompt echo "❯ 1. run the audit" that the numbered-choice
  // cursor pattern matches). Deferred dialogs show their own rows above the box
  // (AGENT_PENDING_DIALOG_PATTERNS, not prompt rows).
  //
  // A PARKED busy row (agentFooterBusyKind) never outranks a dialog below it:
  // the root's turn ended on "✻ Waiting for 1 dynamic workflow to finish", and
  // a dialog drawn under it (a workflow's permission request, "Switch model?",
  // /mcp) is what waits on the user. With the box on screen no dialog is up,
  // and a prompt-like row in or under it is not one (a "❯ 1. …" draft, the
  // "↑/↓ to select" hint of the footer's agent list, an agent's progress
  // summary "Checking which runs are still waiting for approval"). A live
  // spinner outranks any prompt row below it: the turn is running.
  const lines = t.split("\n");
  const boxOpenRow = claudeInputBoxOpenRow(lines);
  let lastBusyRow = -1;
  let lastBusyParked = false;
  let lastBackgroundRow = -1;
  let lastCompletedRow = -1;
  let lastInterruptedRow = -1;
  let lastPromptRow = -1;
  let lastCursorIdleRow = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (AGENT_COMPLETED.test(line)) lastCompletedRow = i;
    if (AGENT_INTERRUPTED_ROW.test(line)) lastInterruptedRow = i;
    if (i > boxOpenRow && AGENT_PROMPT_PATTERNS.some((re) => re.test(line))) lastPromptRow = i;
    if (AGENT_CURSOR_IDLE_PATTERNS.some((re) => re.test(line))) lastCursorIdleRow = i;
    if (isAgentBackgroundWaitOutput(line)) lastBackgroundRow = i;
    const busyKind = agentFooterBusyKind(lines[i]);
    if (busyKind) {
      lastBusyRow = i;
      lastBusyParked = busyKind === "parked";
    }
  }
  const lastEndedRow = Math.max(lastCompletedRow, lastInterruptedRow);
  const dialogBelow = (row) => boxOpenRow < 0 && lastPromptRow > row;
  if (
    lastBackgroundRow > -1 &&
    lastBackgroundRow === lastBusyRow &&
    lastBackgroundRow > lastEndedRow &&
    !dialogBelow(lastBackgroundRow) &&
    lastBackgroundRow >= lastCursorIdleRow
  ) {
    return "background";
  }
  if (
    lastBusyRow > -1 &&
    lastBusyRow > lastEndedRow &&
    lastBusyRow >= lastCursorIdleRow &&
    !(lastBusyParked && dialogBelow(lastBusyRow))
  ) {
    return "busy";
  }
  // A user abort (no hook fires for it) below any busy remnant: report it so
  // the server can settle the run instead of waiting out the fallback timer. A
  // NEWER prompt row below it (the next turn pausing for input while the old
  // transient is still in view) outranks it.
  if (
    lastInterruptedRow > -1 &&
    lastInterruptedRow >= lastCompletedRow &&
    lastInterruptedRow > lastPromptRow
  ) {
    return "interrupted";
  }

  if (lastPromptRow > -1) return "waiting";
  if (
    lastCompletedRow > -1 ||
    lastCursorIdleRow > -1 ||
    AGENT_IDLE_PATTERNS.some((re) => re.test(t))
  ) {
    return "idle";
  }
  return "unknown";
}

// Codex's MCP startup row ("• Starting MCP servers (2/6): linear, notion, …
// (0s • esc to interrupt)") carries the interrupt hint but is never work on
// its own. Codex draws it on every launch and resume (above an idle composer,
// under a resumed session's last answer), when a session restarts its servers
// after a finished turn, and as the header of a turn that retries a failed
// server at its start (for 7+ minutes in the 2026-10 transcripts). Nothing on
// screen tells these apart reliably: the header box scrolls out of the window
// under failed-server warnings or the slash-command popup, and a resume shows
// the last turn's echo. Reading it busy promoted idle tabs and fired a fake
// "Work completed" 120s later. A turn already running under it stays running:
// each idle sample re-arms the dead-man settle while the row's clock ticks.
const CODEX_MCP_STARTUP_ROW = /\bStarting MCP servers\b/;

// True when a footer row is Codex's MCP startup row: only the screen sees it,
// so the hooks-first resolver (readAgentScreen) never masks such a sample.
export function agentFooterShowsMcpStartup(footerText) {
  return String(footerText || "")
    .split("\n")
    .some((line) => CODEX_MCP_STARTUP_ROW.test(line));
}

// What makes a footer row busy: "live" for a working status row (a spinner
// with a gerund or subagent tally, an interrupt hint, an elapsed subagent
// tally), "parked" for the row a root's turn ENDS on while it waits for its
// own background work ("✻ Waiting for 1 dynamic workflow to finish",
// "✻ Waiting for 2 background agents to finish"), else null.
function agentFooterBusyKind(line) {
  if (CODEX_MCP_STARTUP_ROW.test(line)) return null;
  if (
    (AGENT_SPINNER.test(line) && (AGENT_GERUND.test(line) || AGENT_SUBAGENTS.test(line))) ||
    AGENT_INTERRUPT.test(line) ||
    (AGENT_SUBAGENTS.test(line) && AGENT_ELAPSED.test(line))
  ) {
    return "live";
  }
  return AGENT_BLOCKED.test(line) || isAgentBackgroundWaitOutput(line) ? "parked" : null;
}

// True when the footer's bottom-most busy row is a PARKED row: the root ended
// its turn there and has not resumed. Its busy or background verdict proves
// the root's own child work is pending, not that the root moved past a
// question it asked (agent-activity.js keeps such a wait open).
export function agentFooterParked(footerText) {
  const lines = String(footerText || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const kind = agentFooterBusyKind(lines[i]);
    if (kind) return kind === "parked";
  }
  return false;
}

// The row of the bottom-most Claude input-box opening rule (a rule directly
// above a "❯" row) in `lines`, or -1.
function claudeInputBoxOpenRow(lines) {
  for (let i = lines.length - 2; i >= 0; i -= 1) {
    if (AGENT_INPUT_BOX_RULE.test(lines[i]) && AGENT_INPUT_BOX_ROW.test(lines[i + 1])) return i;
  }
  return -1;
}

// Rows Claude Code (2.1.288) draws while a permission request is STILL pending
// but its dialog is off screen, so idle chrome shows with no prompt row: the
// ctrl+o transcript view's one-row footer ("dialog waiting · Showing detailed
// transcript · … · ? for shortcuts" — that view unmounts the dialog host), a
// typing-deferred dialog's dim "Waiting for permission…" row (drawn one margin
// row above the still-visible input box while a draft is being typed; the same
// text sits under the pending tool-use message), and a draft-deferred dialog's
// "Claude has a question/suggestion for you — it shows once you send or clear
// what you're typing." Neither is a dismissal.
// Row-anchored: each is a whole dim row of its own, so prose that merely
// mentions these words mid-sentence (this very file, in a diff) never vetoes.
const AGENT_PENDING_DIALOG_PATTERNS = [
  /^\s*dialog waiting\b/i,
  /^\s*(?:⎿\s*)?waiting for permission\b/i,
  /^\s*Claude has a (?:question|suggestion) for you\b/i,
];

export function agentFooterShowsPendingDialog(footerText) {
  return String(footerText || "")
    .split("\n")
    .some((line) => AGENT_PENDING_DIALOG_PATTERNS.some((re) => re.test(line)));
}

// Claude Code's own input box (2.1.288): a "─" rule — possibly ending in a mode
// label ("──── ultracode ─") — directly above the "❯" input row, the draft's
// wrapped rows, a closing "─" rule, then the box chrome (status line "N% left",
// mode line "⏵⏵ bypass permissions on (shift+tab to cycle)", "? for shortcuts")
// and any agents/workflow rows below it. A history echo of an earlier prompt
// ("❯ continue") has no rules around it.
const AGENT_INPUT_BOX_RULE = /^\s*─{8,}/;
const AGENT_INPUT_BOX_ROW = /^\s*❯(?:\s|$)/;
// The deferred-dialog rows above sit at most a margin row + the row itself
// above the box's opening rule; look a little further for safety.
const AGENT_INPUT_BOX_PENDING_LOOKBACK_ROWS = 4;

// POSITIVE proof that Claude's own input box is back on screen: the box's
// structure (rule, "❯" row, rule) with idle chrome BELOW its closing rule, no
// pending-dialog row in the classifier's footer window and no prompt row in
// it at or below the box (one above it is history), and no
// deferred-dialog row just above the box. Stricter than classifyAgentFooter's
// "idle", which a bare "✻ Worked for 3s" transient (lastCompletedRow), a Cursor
// composer or Tip row, a Codex status row, or prose that merely mentions "plan
// mode" / "bypass permissions" (history mid-redraw, a dialog's own command
// text) also yields — none of those is the box. Codex and Cursor never pass:
// their waits end only on busy/interrupted evidence, as before.
//
// Claude Code hides the prompt input — and with it every one of these chrome
// rows — for as long as a permission dialog is the top dialog (REPL `visible =
// !dialogShown && …`), INCLUDING the dialog's "Tab to amend" sub-state, which
// only turns an option into an inline input inside the dialog's own select.
// The dialog box's own rows ("Esc to cancel · Tab to amend", "2. No") can
// linger a few frames below the restored input box after an answer (seen in the
// 2026-10-05 incident capture), so they are deliberately NOT vetoes; a
// still-mounted dialog always carries a prompt row.
//
// `screenText` is the mirror's whole viewport (bottom row last); the prompt and
// pending-dialog vetoes read only its footer (agentFooterLines over
// `footerRows`) — the same window classifyAgentFooter reads, so history prose
// far above can never veto — while the box itself may sit higher: an agents
// panel ("← for agents") or a tall draft can push its "❯" row out of that
// window. Default: the whole text.
export function agentFooterHasInputChrome(screenText, { footerRows = Infinity } = {}) {
  const lines = String(screenText || "").split("\n");
  const box = findClaudeInputBox(lines);
  if (!box) return false;
  for (const i of agentFooterRowIndexes(lines, footerRows)) {
    // A prompt row above the box is history (classifyAgentFooter).
    if (i >= box.promptRow - 1 && AGENT_PROMPT_PATTERNS.some((re) => re.test(lines[i]))) return false;
    if (AGENT_PENDING_DIALOG_PATTERNS.some((re) => re.test(lines[i]))) return false;
  }
  // Skip the fullscreen gap here too: the deferred row is the nearest content.
  const above = agentFooterLines(lines.slice(0, box.promptRow - 1), AGENT_INPUT_BOX_PENDING_LOOKBACK_ROWS);
  if (above.some((line) => AGENT_PENDING_DIALOG_PATTERNS.some((re) => re.test(line)))) {
    return false;
  }
  return lines
    .slice(box.closeRow + 1)
    .some((line) => AGENT_IDLE_PATTERNS.some((re) => re.test(line)));
}

// The bottom-most "❯" row that a rule opens, and the rule that closes it, or
// null when that row has no closing rule. (A dialog's "❯ 1. Yes" cursor row
// never qualifies: inside the footer it is a prompt row, and there is never a
// rule directly over it. Neither does a selected workflow row, "❯ ◯ …".)
// The closing rule may start with text: claude-session-runner's "report-viewer:
// Claude model requests now use account 3; …" notice lands on it and Claude
// repaints only changed cells, so the overwrite stays until a full redraw
// (the 2026-10-13 replays of a 43-minute workflow kept it the whole run).
// Under ~90 columns the notice leaves fewer than 8 rule cells (and under its
// own length it wraps), so the notice's prefix closes the box too.
const AGENT_INPUT_BOX_CLOSE_RULE = /─{8,}|^report-viewer: /;
function findClaudeInputBox(lines) {
  for (let i = lines.length - 1; i > 0; i -= 1) {
    if (!AGENT_INPUT_BOX_ROW.test(lines[i]) || !AGENT_INPUT_BOX_RULE.test(lines[i - 1])) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (AGENT_INPUT_BOX_CLOSE_RULE.test(lines[j])) return { promptRow: i, closeRow: j };
    }
    return null;
  }
  return null;
}

// Claude Code (2.1.288) lists each dynamic workflow on its own row BELOW the
// input box, under the status and mode lines:
//   "  ◯ atlas-lessons-brainstorm  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱  10/12 · 41m15s · ↓ 2.3m tokens"
// ("❯ ◯ …" while the footer selection is on it; █/░ instead of ▰/▱ where the
// geometric shapes bleed; narrower panes drop the stats from the right). It is
// the one sign of a running workflow a root shows for sure: the turn that
// launched it may end on "✻ Waiting for 1 dynamic workflow to finish" (busy
// above) or on nothing at all (the 2026-10-13 Report Viewer capture).
//
// One look at the row proves nothing. A completed, failed or stopped workflow
// keeps it for 30s after its result is delivered, with the same glyph and
// shape (only the bullet's colour changes), and done < total is no proof
// either: failed agents are not counted done. What separates them is the clock:
// a running row's elapsed ticks every second (every minute past an hour, every
// hour past a day) and its tally and token count move, while a finished row is
// frozen at its end time. claudeWorkflowRowsAdvanced compares two samples.
//
// Only rows below the bottom-most input box count, so an agent quoting a row
// (this file's own history, a debugging session) never does: prose is above it.
const CLAUDE_WORKFLOW_ROW = /^\s*(?:❯\s+)?◯\s+(\S.*?)\s+([▰▱]+|[█░]+)(?:\s+(.*?))?\s*$/;
const CLAUDE_WORKFLOW_AGENTS = /^\d+\/\d+$/;
const CLAUDE_WORKFLOW_ELAPSED = /^(?:\d+s|\d+m\d{2}s|\d+h\d{2}m|\d+d\d{2}h)$/;
const CLAUDE_WORKFLOW_TOKENS = /^[↓↑] \d+(?:\.\d+)?[kmbt]? tokens$/;

export function claudeWorkflowRows(screenText) {
  const lines = Array.isArray(screenText) ? screenText : String(screenText || "").split("\n");
  const box = findClaudeInputBox(lines);
  if (!box) return [];
  const rows = [];
  for (let i = box.closeRow + 1; i < lines.length; i += 1) {
    const row = claudeWorkflowRow(lines[i]);
    if (row) rows.push(row);
  }
  return rows;
}

// One workflow row parsed, or null when `line` is not one.
function claudeWorkflowRow(line) {
  const match = CLAUDE_WORKFLOW_ROW.exec(line);
  if (!match) return null;
  const [, name, bar, stats = ""] = match;
  const row = {
    name,
    barWidth: bar.length,
    fill: bar.replace(/[▱░]/g, "").length,
    agents: null,
    elapsed: null,
    tokens: null,
  };
  for (const segment of stats.split(" · ").map((part) => part.trim())) {
    if (CLAUDE_WORKFLOW_AGENTS.test(segment)) row.agents = segment;
    else if (CLAUDE_WORKFLOW_ELAPSED.test(segment)) row.elapsed = segment;
    else if (CLAUDE_WORKFLOW_TOKENS.test(segment)) row.tokens = segment;
  }
  return row;
}

// True when a workflow row in `current` moved since `previous` (both from
// claudeWorkflowRows): the same row (name, and its rank among rows of that
// name) shows a different elapsed time, agent tally or token count, or the
// same-width bar a different fill. Only rows painted through their elapsed
// time take part: a read can land mid-frame, and a frozen row caught half
// repainted ("10/1" for "10/12") must not count as a move — the tally and bar
// are drawn before the elapsed. A field missing from either sample is not
// compared, so a resize that drops stats or re-truncates a name never counts
// either. Two more shapes are not moves:
//   • a name whose row count changed: when one of two same-named rows (or two
//     names truncated alike) is evicted after its 30s linger, the survivor
//     takes its rank and would be compared with the evicted row's stats;
//   • a row that is complete now (all agents done, or a full bar with no
//     tally): Claude repaints a finishing workflow's row once more at N/N
//     with its final elapsed, then freezes it (35 of 38 completions in the
//     2026-10-13 replays). A workflow that adds agents after N/N moves again.
export function claudeWorkflowRowsAdvanced(previous, current) {
  if (!Array.isArray(previous) || !Array.isArray(current) || !previous.length) return false;
  const counts = (rows) => rows.reduce((map, row) => map.set(row.name, (map.get(row.name) || 0) + 1), new Map());
  const keyed = (rows) => {
    const seen = new Map();
    return rows.map((row) => {
      const rank = seen.get(row.name) || 0;
      seen.set(row.name, rank + 1);
      return [`${row.name}\n${rank}`, row];
    });
  };
  const before = new Map(keyed(previous));
  const countBefore = counts(previous);
  const countNow = counts(current);
  return keyed(current).some(([key, row]) => {
    const old = before.get(key);
    if (!old || row.elapsed === null || old.elapsed === null) return false;
    if (countBefore.get(row.name) !== countNow.get(row.name)) return false;
    if (claudeWorkflowRowComplete(row)) return false;
    const moved = (field) => row[field] !== null && old[field] !== null && row[field] !== old[field];
    return (
      moved("elapsed") ||
      moved("agents") ||
      moved("tokens") ||
      (row.barWidth === old.barWidth && row.fill !== old.fill)
    );
  });
}

// True when any of `rows` (claudeWorkflowRows) is not complete yet: a running
// workflow, or a failed or stopped one in its 30s linger. No rows at all, or
// only complete ones, means nothing the root launched is still working.
export function claudeWorkflowRowsPending(rows) {
  return Array.isArray(rows) && rows.some((row) => !claudeWorkflowRowComplete(row));
}

function claudeWorkflowRowComplete(row) {
  const tally = /^(\d+)\/(\d+)$/.exec(row.agents || "");
  if (tally) return Number(tally[2]) > 0 && tally[1] === tally[2];
  return row.barWidth > 0 && row.fill === row.barWidth;
}

// A Claude root turn that an API error ENDED, read off the screen: the
// fallback for a session launched before its StopFailure hook matched every
// error (a running Claude keeps the hooks it launched with), or a hook that
// never arrived. Claude Code (2.1.288) ends such a turn with its error bullet,
// wrapped rows under it, then the turn's completion row, right above its input
// box (the 2026-10 transcripts: every sleep stop, 130 of 174 503s):
//   "⏺ API Error: Your computer went to sleep mid-response. The response …"
//   "✻ Cogitated for 8h 54m 57s · done 6:43 AM"
//   "report-viewer: Claude inference connection failed; the request was not…"
//   "❯ "
// The runner's notice lands on the box's opening rule and stays there (Claude
// repaints only changed cells), as can a stale cell after the bullet
// ("⏺eAPI Error:"). Claude may right-align a hint on a row of its own just
// above the box ("new task? /clear to save 173k tokens", "2% until
// auto-compact") and draw its session survey there ("● How is Claude doing
// this session? (optional)" over "1: Bad  2: Fine  3: Good  0: Dismiss").
// Nothing but those rows may sit between the error and the box: a spinner there ("✻ Waiting for 1 dynamic
// workflow to finish", the other 31 503s) is a root that revives on its own
// when that work finishes, and a newer event row is a turn that went on. A
// completion row that says a shell is "still running", a background-shell
// count or a pending workflow row under the box, and any spinner, busy or
// interrupted row there are the same: work that wakes the root again. An event
// row that merely QUOTES an error ("⏺ The run failed with: API Error: …")
// never matches, nor does an indented quote in a reply: the error text must
// open a bullet at column 0. A stale runner notice anywhere above the box
// (between the error and its completion row, or over a wrapped row: the
// 2026-10-15 503 frame) is skipped. The completion verb may be non-ASCII
// ("Sautéed for 13h 56m 29s").
// `footerText` is a mirror read's rows, bottom row last (blank rows are
// skipped, so the whole viewport works too). -> { message } | null.
const CLAUDE_API_ERROR_ROW = /^[⏺●].?\s*(API Error:.*?)\s*$/;
// AGENT_COMPLETED is ASCII-only (classifyAgentFooter keeps it so).
const CLAUDE_COMPLETED_ROW = /\b[A-Z]\p{Ll}+ for \d+\s*[hms]\b/u;
const CLAUDE_EVENT_ROW = /^\s*[⏺●]/;
const CLAUDE_WRAPPED_ROW = /^ {2}[^\s⎿]/;
const CLAUDE_WRAPPED_ROWS_MAX = 8;
const CLAUDE_RUNNER_NOTICE_ROW = /^report-viewer: /;
// Indented past a wrapped message row (two spaces), so prose never counts.
const CLAUDE_HINT_ROW = /^\s{3,}\S/;
const CLAUDE_SURVEY_ROWS = [
  /^\s*●\s+How is Claude doing this session\?/,
  /^\s*1: Bad\s+2: Fine\s+3: Good\s+0: Dismiss\b/,
];
const CLAUDE_STILL_RUNNING = /\bstill running\b/i;
const CLAUDE_BACKGROUND_SHELLS = /\b\d+ (?:background )?shells?\b/i;

export function claudeFooterApiErrorStop(footerText) {
  const lines = (Array.isArray(footerText) ? footerText : String(footerText || "").split("\n"))
    .map((line) => String(line ?? ""))
    .filter((line) => line.trim());
  const opensBox = (line) => AGENT_INPUT_BOX_RULE.test(line) || CLAUDE_RUNNER_NOTICE_ROW.test(line);
  let box = -1;
  for (let i = lines.length - 1; i > 0; i -= 1) {
    if (AGENT_INPUT_BOX_ROW.test(lines[i]) && opensBox(lines[i - 1])) {
      box = i;
      break;
    }
  }
  if (box < 0) return null;
  const above = lines.slice(0, box - 1).filter((line) => !CLAUDE_RUNNER_NOTICE_ROW.test(line));
  lines.splice(0, box - 1, ...above);
  box = above.length + 1;
  for (const line of lines.slice(box + 1)) {
    const workflow = claudeWorkflowRow(line);
    if (
      CLAUDE_EVENT_ROW.test(line) ||
      AGENT_SPINNER.test(line) ||
      agentFooterBusyKind(line) ||
      AGENT_INTERRUPTED_ROW.test(line) ||
      CLAUDE_BACKGROUND_SHELLS.test(line) ||
      (workflow && !claudeWorkflowRowComplete(workflow))
    ) {
      return null;
    }
  }
  const chrome = (line) =>
    opensBox(line) ||
    CLAUDE_SURVEY_ROWS.some((re) => re.test(line)) ||
    (CLAUDE_HINT_ROW.test(line) && !AGENT_SPINNER.test(line) && !CLAUDE_EVENT_ROW.test(line));
  let row = box - 1;
  while (row >= 0 && chrome(lines[row])) row -= 1;
  if (row >= 0 && AGENT_SPINNER.test(lines[row])) {
    if (!CLAUDE_COMPLETED_ROW.test(lines[row]) || CLAUDE_STILL_RUNNING.test(lines[row])) return null;
    row -= 1;
  }
  const last = row;
  while (row >= 0 && last - row < CLAUDE_WRAPPED_ROWS_MAX && CLAUDE_WRAPPED_ROW.test(lines[row])) row -= 1;
  const match = row >= 0 ? CLAUDE_API_ERROR_ROW.exec(lines[row]) : null;
  if (!match) return null;
  const wrapped = lines.slice(row + 1, last + 1).map((line) => line.trim());
  return { message: [match[1], ...wrapped].join(" ") };
}

// Claude Code's own input box, read cell by cell, for the one place the app
// types into a Claude session itself: the stops chip's Continue
// (agent-continue.js) pastes "continue" there and presses Enter only when this
// says the box holds nothing typed, then again that it holds exactly the paste.
// `frame` is one mirror read: `rows[r].cells[c] = { chars, dim }` (one cell per
// column, "" for a wide character's second column, the SGR dim bit), plus the
// cursor's `cursorRow` and `cursorCol`. Claude (2.1.288) draws the input row as
// "❯" + NBSP and parks the terminal cursor right after it (the 2026-10-16 sleep
// stop: row 38, col 3); typed text is never dim, while its placeholder
// ('Try "fix lint errors"'), its suggested next prompt ("yes, build the fork
// with the retile fix too") and the queued-prompt hint are all dim (SGR 2 in
// the 2026-10 transcripts). The box's OPENING rule may be report-viewer's own
// runner notice ("report-viewer: Claude inference connection failed; …"),
// painted over it in the very stop frame this reads and kept until Claude
// repaints that row; its closing rule may carry the account-switch notice
// (findClaudeInputBox). -> { state, text, workflowRows }:
//   "empty"   nothing typed (blank, or dim text only), the cursor on the row;
//   "text"    typed characters: `text` is them, trimmed, rows joined by "\n";
//   "queued"  "Press up to edit queued messages": Enter would send the queue;
//   "unknown" anything a paste could land in wrong: no box, a box without both
//             rules, the cursor outside it, a footer selection ("❯ ◯ audit",
//             a dialog's "❯ 1. Yes"), vim's NORMAL or VISUAL mode.
// `workflowRows` (claudeWorkflowRows' shape) are the rows under THIS box:
// claudeWorkflowRows itself finds no box under the notice opener.
const CLAUDE_COMPOSER_ROW = /^\s*❯/;
const CLAUDE_COMPOSER_SELECTION = /^\s*❯\s*(?:◯|\d+\.(?:\s|$))/;
const CLAUDE_COMPOSER_QUEUED = /^Press up to edit queued messages\b/;
const CLAUDE_VIM_NOT_INSERT = /^\s*-- (?:NORMAL|VISUAL)\b/;

export function readClaudeComposer(frame) {
  const unknown = { state: "unknown", text: null, workflowRows: [] };
  const rows = Array.isArray(frame?.rows) ? frame.rows : [];
  const cellsOf = (r) => (Array.isArray(rows[r]?.cells) ? rows[r].cells : []);
  const chars = (cell) => (typeof cell?.chars === "string" ? cell.chars : "");
  const lines = rows.map((_, r) => cellsOf(r).map(chars).join(""));
  let promptRow = lines.length - 1;
  while (promptRow >= 0 && !CLAUDE_COMPOSER_ROW.test(lines[promptRow])) promptRow -= 1;
  if (promptRow < 1 || !AGENT_INPUT_BOX_ROW.test(lines[promptRow])) return unknown;
  if (CLAUDE_COMPOSER_SELECTION.test(lines[promptRow])) return unknown;
  const opener = lines[promptRow - 1];
  if (!AGENT_INPUT_BOX_RULE.test(opener) && !CLAUDE_RUNNER_NOTICE_ROW.test(opener)) return unknown;
  let closeRow = promptRow + 1;
  while (closeRow < lines.length && !AGENT_INPUT_BOX_CLOSE_RULE.test(lines[closeRow])) closeRow += 1;
  if (closeRow >= lines.length) return unknown;
  const below = lines.slice(closeRow + 1);
  if (below.some((line) => CLAUDE_VIM_NOT_INSERT.test(line))) return unknown;
  const markerCol = cellsOf(promptRow).findIndex((cell) => chars(cell).trim() !== "");
  // Dim cells read as blanks of their own width: never typed text.
  const typedRows = [];
  for (let r = promptRow; r < closeRow; r += 1) {
    const cells = cellsOf(r).slice(r === promptRow ? markerCol + 1 : 0);
    typedRows.push(cells.map((cell) => (cell?.dim && chars(cell) ? " " : chars(cell))).join("").trimEnd());
  }
  const text = typedRows.join("\n").trim();
  const workflowRows = below.map(claudeWorkflowRow).filter(Boolean);
  if (text) return { state: "text", text, workflowRows };
  if (frame.cursorRow !== promptRow || !(frame.cursorCol > markerCol)) return unknown;
  const hint = cellsOf(promptRow).slice(markerCol + 1).map(chars).join("").trim();
  return { state: CLAUDE_COMPOSER_QUEUED.test(hint) ? "queued" : "empty", text: "", workflowRows };
}

export function claudeComposerState(frame) {
  return readClaudeComposer(frame).state;
}

// --- Hooks-first agent state (phase 4 increment 4.26) -----------------------
// Two readers per agent CLI and the resolver between them. The screen reader
// (readAgentScreen) is the sample agent-activity.js runAgentScreenSample made
// inline, moved here whole; the structured reader (structuredStateFor) is the
// session's last hook record (agentHookRecord, kept by the /signal route). The
// registry (agent-adapters.js) binds both to each leaf's data-only stateRules:
//   screenOnly          verdicts no hook reports (an interrupt; a Codex or
//                       Cursor approval): never masked, low confidence;
//   mcpStartupRow       Codex's "Starting MCP servers" footer is screen-only;
//   apiErrorStop        claudeFooterApiErrorStop is read off whole frames;
//   deferDoneModes      no structured verdict while the done confirmation runs
//                       in one of these modes (the screen settles those);
//   doneVetoScreenOnly  hooks mode keeps the done confirmation's screen veto;
//   turnStartHook       a hook reports every turn's start (Claude's
//                       UserPromptSubmit, accepted or automatic); false: a
//                       busy screen after a Stop may be a turn no hook reports
//                       (a Cursor auto-turn, a Codex queued prompt), so it
//                       wins over a settled structured verdict
//                       (turnStartScreenOnly).
// `rules` may be null (a kind with no adapter): no per-kind rule applies.
// Pure: no I/O, no clock read.

// The activity state a screen verdict stands for ("unknown": none).
// "interrupted" and "idle" both stand for a settled turn (finished or idle).
export const SCREEN_VERDICT_STATE = Object.freeze({
  busy: "running",
  background: "running",
  waiting: "waiting",
  interrupted: "idle",
  idle: "idle",
  unknown: null,
});

const AGENT_HOOK_STATES = ["idle", "running", "waiting", "finished"];

function screenVerdictState(verdict) {
  return Object.hasOwn(SCREEN_VERDICT_STATE, verdict) ? SCREEN_VERDICT_STATE[verdict] : null;
}

// One mirror read (terminal-screen.js readViewport) classified: the calls
// runAgentScreenSample made, in the same mid-frame guard, with its side
// effects returned instead of made. `previousRows` are the workflow rows of
// this agent run's last whole sample (or null), `footerRows` the classifier's
// window (SCREEN_FOOTER_ROWS). -> {verdict, state, source: "screen",
// screenOnly, turnStartScreenOnly, confidence, evidence, workflowRows,
// workflowHoldEnded}:
//   turnStartScreenOnly a running verdict (busy, background) of a kind whose
//                      turn starts no hook reports (rules.turnStartHook
//                      false): it outranks a settled structured verdict;
//   evidence           applyAgentScreenVerdict's, minus its readStartedAt;
//   workflowRows       this frame's claudeWorkflowRows, the next sample's
//                      previousRows; null exactly on a frame mid-repaint
//                      (agentViewMidFrame), whose rows may be half drawn, so
//                      the caller keeps the rows it has;
//   workflowHoldEnded  the caller ends the workflow hold (aiWorkflowLive) now.
export function readAgentScreen(view, { previousRows = null, footerRows = Infinity } = {}, rules = null) {
  const lines = Array.isArray(view?.lines) ? view.lines : [];
  const footer = agentViewFooterLines(view, footerRows).join("\n");
  // The input box may sit above the footer window (an agents panel or a tall
  // draft below it), so the box is found in the whole viewport; its vetoes
  // still read only the footer rows.
  const inputChrome = agentFooterHasInputChrome(lines.join("\n"), { footerRows });
  let workflowRows = null;
  let workflowAdvanced = false;
  let workflowHoldEnded = false;
  // A Claude turn an API error ended (claudeFooterApiErrorStop), read only
  // from a whole frame: one mid-repaint may show a stale error row.
  let apiErrorStop = null;
  if (!agentViewMidFrame(view)) {
    if (rules?.apiErrorStop) apiErrorStop = claudeFooterApiErrorStop(lines);
    // Workflow rows prove live work only by moving between two samples of the
    // same agent run, so every whole sample records them, whatever its verdict.
    workflowRows = claudeWorkflowRows(lines);
    workflowAdvanced = claudeWorkflowRowsAdvanced(previousRows, workflowRows);
    // Two whole samples in a row with the box on screen show every row
    // finished (or the finished rows evicted): whatever moved is done, so its
    // hold ends now rather than AI_WORKFLOW_LIVE_HOLD_MS after the last move,
    // and an Esc on the turn its result wakes is a real abort. One sample is
    // not enough: a workflow between phases shows N/N until its next agents
    // start, and the "?" shortcuts panel hides the rows.
    const finished = (rows) => Array.isArray(rows) && rows.length > 0 && !claudeWorkflowRowsPending(rows);
    workflowHoldEnded = inputChrome && finished(previousRows) && (finished(workflowRows) || !workflowRows.length);
  }
  const verdict = classifyAgentFooter(footer);
  const screenOnly = Boolean(
    rules?.screenOnly?.includes(verdict) || (rules?.mcpStartupRow && agentFooterShowsMcpStartup(footer)),
  );
  return {
    verdict,
    state: screenVerdictState(verdict),
    source: "screen",
    screenOnly,
    turnStartScreenOnly: rules?.turnStartHook === false && screenVerdictState(verdict) === "running",
    confidence: screenOnly ? "low" : "medium",
    evidence: {
      inputChrome,
      pendingDialog: agentFooterShowsPendingDialog(footer),
      parked: agentFooterParked(footer),
      workflowAdvanced,
      apiErrorStop,
    },
    workflowRows,
    workflowHoldEnded,
  };
}

// The record a /signal hook leaves (session.agentHook, which
// agent-activity.js noteAgentHook stamps with the hook's own time, the
// aiSession it arrived in and that run's lifecycle generation), from the
// outcome the route already computed.
// `type` is the route's type where it records: the resolved "waiting" |
// "running" | "done" at the final dispatch. -> {state, origin} | null:
//   claude-submit, cursor-submit  accepted: running/"submit"; a refused root
//                                 Claude UserPromptSubmit the agent made
//                                 itself (`automatic`: a task notification,
//                                 a /loop or cron wakeup): running/"automatic";
//   cursor-stop                   status "aborted" (`aborted`; the route
//                                 ignores it otherwise): idle/"aborted";
//   waiting                       waiting/"prompt" for a permission prompt
//                                 (`waitOrigin`), else waiting/"message";
//   running                       running/"work" (a Stop held for its work);
//   done                          finished/"stop", or finished/"stop-failure"
//                                 for a StopFailure (`stopFailure`, or the
//                                 type "claude-stop-failure");
//   anything else (SessionStart, resume-exited, a child or foreign event): null.
export function agentHookRecord(
  type,
  { waitOrigin = null, accepted = false, automatic = false, aborted = false, stopFailure = false } = {},
) {
  switch (type) {
    case "claude-submit":
    case "cursor-submit":
      if (accepted) return { state: "running", origin: "submit" };
      return type === "claude-submit" && automatic ? { state: "running", origin: "automatic" } : null;
    case "cursor-stop":
      return aborted ? { state: "idle", origin: "aborted" } : null;
    case "waiting":
      return { state: "waiting", origin: waitOrigin === "prompt" ? "prompt" : "message" };
    case "running":
      return { state: "running", origin: "work" };
    case "claude-stop-failure":
      return { state: "finished", origin: "stop-failure" };
    case "done":
      return { state: "finished", origin: stopFailure ? "stop-failure" : "stop" };
    default:
      return null;
  }
}

// The session's structured verdict, or null when it has none to trust: no
// hook record, one from another agent run, one from another lifecycle
// generation of this run (an in-TUI /clear, /resume or /new advances the
// generation and keeps the run: the record is the previous conversation's;
// a record and a session with no generation match, either alone does not), a
// done confirmation running in one of rules.deferDoneModes, or a viewer Enter
// of this lifecycle newer than the record (the user answered or submitted
// since). An Enter a claude-submit already consumed vouched that submit, whose
// own record is the newer one, so it never voids a record (its stamp may land
// just after the hook's time).
// -> {state, source: "hook", confidence: "high", at, origin} | null.
export function structuredStateFor(rules, session) {
  const hook = session?.agentHook;
  if (!hook || !session.aiSession || hook.aiSession !== session.aiSession) return null;
  if ((hook.generation ?? null) !== (session.agentLifecycleGeneration ?? null)) return null;
  if (!AGENT_HOOK_STATES.includes(hook.state)) return null;
  if (session.aiPendingDoneMode != null && rules?.deferDoneModes?.includes(session.aiPendingDoneMode)) {
    return null;
  }
  for (const enter of Array.isArray(session.aiSubmitEnters) ? session.aiSubmitEnters : []) {
    if (!enter || enter.consumed || enter.generation !== session.agentLifecycleGeneration) continue;
    if (enter.at > hook.at) return null;
  }
  return { state: hook.state, source: "hook", confidence: "high", at: hook.at, origin: hook.origin };
}

// A permission prompt's wait the screen proves gone: a dialog's end fires no
// hook, so a prompt-origin structured wait never outranks a settled or busy
// screen (agent-activity.js applyPromptGoneSample judges the exit itself).
function screenShowsPromptGone(structured, screen) {
  const state = screenVerdictState(screen?.verdict);
  return structured?.state === "waiting" && structured.origin === "prompt" && state != null && state !== "waiting";
}

// A running screen of a kind whose turn starts no hook reports
// (turnStartScreenOnly: Codex, Cursor) over a structured verdict a Stop or an
// aborted stop left (finished, idle, or a question's wait): a turn of its own
// (an auto-turn, a queued prompt), which only the screen can see. Over a
// running verdict it is no news: the hook's verdict stands.
function screenShowsUnhookedTurn(structured, screen) {
  return (
    screen?.turnStartScreenOnly === true &&
    screenVerdictState(screen.verdict) === "running" &&
    (structured?.state === "finished" || structured?.state === "idle" || structured?.state === "waiting")
  );
}

// Does the screen decide over a structured verdict? For a verdict no hook
// reports (screenOnly), a prompt it proves gone, a turn no hook reports
// starting, and the exits applyAgentScreenVerdict takes before its verdict
// branches: moving workflow rows, a parked root, an API-error stop. `screen`
// is a readAgentScreen sample or its stored summary ({verdict, screenOnly,
// turnStartScreenOnly, evidence}).
function screenWinsOver(structured, screen) {
  if (!screen) return false;
  const evidence = screen.evidence || {};
  return Boolean(
    screen.screenOnly ||
      evidence.workflowAdvanced ||
      evidence.parked ||
      evidence.apiErrorStop ||
      screenShowsPromptGone(structured, screen) ||
      screenShowsUnhookedTurn(structured, screen),
  );
}

// Does a screen verdict contradict structured state `state`? A settled verdict
// (idle, interrupted) agrees with finished and idle; "unknown" with anything.
function screenContradicts(state, verdict) {
  const screenState = screenVerdictState(verdict);
  if (screenState == null) return false;
  if (screenState === "idle") return state === "running" || state === "waiting";
  return screenState !== state;
}

// The screen verdict the activity machine acts on (applyAgentScreenVerdict),
// by mode: "legacy" the screen's; "shadow" the screen's, with `masked`
// computed; "hooks" "unknown" (no transition) when masked. Masked: a
// structured verdict is current, the screen does not win over it
// (screenWinsOver) and its verdict contradicts it.
// -> {verdict, masked, source, confidence}.
export function resolveAgentState(structured, screen, mode = "legacy") {
  const verdict = screen?.verdict ?? "unknown";
  if ((mode !== "shadow" && mode !== "hooks") || !structured || !screen) {
    return { verdict, masked: false, source: "screen", confidence: screen?.confidence ?? null };
  }
  const promptGone = screenShowsPromptGone(structured, screen);
  const masked = !screenWinsOver(structured, screen) && screenContradicts(structured.state, verdict);
  return {
    verdict: mode === "hooks" && masked ? "unknown" : verdict,
    masked,
    source: masked ? "hook" : "screen",
    confidence: masked ? "high" : promptGone ? "low" : (screen.confidence ?? null),
  };
}

// The state the hooks-first resolver holds now, beside the legacy machine's
// (session.activity.state), for the shadow's comparison. `structured` is
// structuredStateFor's verdict, `screen` the last whole-frame sample (or its
// summary), either may be null. With no structured verdict, or a screen that
// wins over it, hooks mode runs the same screen machine as legacy: the legacy
// state. Otherwise the structured state, except that a settled one (finished
// or idle) keeps a settled legacy state: which of the two a turn settles to is
// the machine's own bookkeeping. -> {hooksState, fromHooks}.
export function shadowHooksState(legacyState, structured, screen) {
  if (!structured || !AGENT_HOOK_STATES.includes(structured.state) || screenWinsOver(structured, screen)) {
    return { hooksState: legacyState, fromHooks: false };
  }
  const settled = (state) => state === "finished" || state === "idle";
  return {
    hooksState: settled(structured.state) && settled(legacyState) ? legacyState : structured.state,
    fromHooks: true,
  };
}
