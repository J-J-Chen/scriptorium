import {
  claudePidMapMatchesProcessStart,
  psTreeAgentDetails,
  psTreeHasAgent,
} from "../agent-process.js";
import { check, finish } from "./probe-lib.mjs";

const socket = "/tmp/rv-process-probe.sock";
const rows = (...lines) => `${lines.join("\n")}\n`;

const toolChild = rows(
  `100 1 100 -1 ?? node ptyhost.js --sock ${socket}`,
  "110 100 110 130 ttys001 node /opt/claude",
  "120 110 110 130 ttys001 node /tools/helper",
  "130 120 130 130 ttys001 /bin/bash -lc make",
);
const toolDetail = psTreeAgentDetails(toolChild, [socket]).get(socket);
check(
  "a provider remains live while a non-provider child owns the tty",
  toolDetail?.provider === "claude" && toolDetail.pid === 110,
  JSON.stringify(toolDetail),
);

const nestedProvider = rows(
  `200 1 200 -1 ?? node ptyhost.js --sock ${socket}`,
  "210 200 210 230 ttys002 node /opt/claude",
  "220 210 210 230 ttys002 /bin/bash -lc codex",
  "230 220 230 230 ttys002 /vendor/aarch64/bin/codex",
);
const nestedDetail = psTreeAgentDetails(nestedProvider, [socket]).get(socket);
check(
  "a nested Codex tool cannot replace its root Claude conversation",
  nestedDetail?.provider === "claude" && nestedDetail.pid === 210,
  JSON.stringify(nestedDetail),
);

const backgroundProvider = rows(
  `300 1 300 -1 ?? node ptyhost.js --sock ${socket}`,
  "310 300 310 310 ttys003 /bin/zsh",
  "320 310 320 310 ttys003 node /opt/codex",
);
check(
  "an idle shell background agent is not promoted",
  !psTreeHasAgent(backgroundProvider, [socket]),
);

const nativeCodex = rows(
  `400 1 400 -1 ?? node ptyhost.js --sock ${socket}`,
  "410 400 410 410 ttys004 node /opt/codex",
  "420 410 410 410 ttys004 /vendor/aarch64/bin/codex",
);
const codexDetail = psTreeAgentDetails(nativeCodex, [socket]).get(socket);
check(
  "Codex root selection uses the native child PID for rollout lsof",
  codexDetail?.provider === "codex" && codexDetail.pid === 420,
  JSON.stringify(codexDetail),
);

const cursorAgent = rows(
  `500 1 500 -1 ?? node ptyhost.js --sock ${socket}`,
  "510 500 510 510 ttys005 /Users/you/.local/bin/agent --yolo",
);
const cursorDetail = psTreeAgentDetails(cursorAgent, [socket]).get(socket);
check(
  "Cursor CLI `agent` is a live provider",
  cursorDetail?.provider === "cursor" && cursorDetail.pid === 510,
  JSON.stringify(cursorDetail),
);

const cursorSea = rows(
  `600 1 600 -1 ?? node ptyhost.js --sock ${socket}`,
  "610 600 610 610 ttys006 /Users/you/.local/share/cursor-agent/versions/x/cursor-agent-sea --trust",
);
const cursorSeaDetail = psTreeAgentDetails(cursorSea, [socket]).get(socket);
check(
  "Cursor versioned sea binary is a live provider",
  cursorSeaDetail?.provider === "cursor" && cursorSeaDetail.pid === 610,
  JSON.stringify(cursorSeaDetail),
);

const nestedCursor = rows(
  `700 1 700 -1 ?? node ptyhost.js --sock ${socket}`,
  "710 700 710 730 ttys007 node /opt/claude",
  "720 710 710 730 ttys007 /bin/zsh -lc agent",
  "730 720 730 730 ttys007 /Users/you/.local/bin/agent --print hi",
);
const nestedCursorDetail = psTreeAgentDetails(nestedCursor, [socket]).get(socket);
check(
  "a nested Cursor tool cannot replace its root Claude conversation",
  nestedCursorDetail?.provider === "claude" && nestedCursorDetail.pid === 710,
  JSON.stringify(nestedCursorDetail),
);

const cursorWorker = rows(
  `800 1 800 -1 ?? node ptyhost.js --sock ${socket}`,
  "810 800 810 810 ttys008 /bin/zsh",
  "820 810 820 810 ttys008 /opt/cursor-agent-worker-sea --pool x",
);
check(
  "a Cursor worker binary is not a provider root",
  !psTreeHasAgent(cursorWorker, [socket]),
);

// No controlling tty (platform.js isNoTty): ps prints "??" on macOS and "?" on
// Linux. Such a provider is a background one and is never promoted, even in
// its own foreground-looking group; a Linux pts/N provider is.
for (const [label, tty] of [["macOS", "??"], ["Linux", "?"]]) {
  const ttyless = rows(
    `900 1 900 -1 ${tty} node ptyhost.js --sock ${socket}`,
    `910 900 910 910 ${tty} node /opt/claude`,
  );
  check(
    `a provider with no tty ("${tty}", ${label}) is never promoted`,
    !psTreeHasAgent(ttyless, [socket]) && !psTreeAgentDetails(ttyless, [socket]).has(socket),
    JSON.stringify([...psTreeAgentDetails(ttyless, [socket])]),
  );
}
const linuxPts = rows(
  `950 1 950 -1 ? node ptyhost.js --sock ${socket}`,
  "960 950 960 960 pts/3 node /opt/claude",
);
const linuxPtsDetail = psTreeAgentDetails(linuxPts, [socket]).get(socket);
check(
  "a Linux pts/N provider under a tty-less (\"?\") host is live",
  linuxPtsDetail?.provider === "claude" && linuxPtsDetail.pid === 960 && psTreeHasAgent(linuxPts, [socket]),
  JSON.stringify(linuxPtsDetail),
);

const localStart = "Wed Jul 29 17:54:19 2026";
const localStartMs = Date.parse(localStart);
check(
  "Claude's current PID map initialization epoch may lag ps's process start",
  claudePidMapMatchesProcessStart(
    {
      startedAt: localStartMs + 3997,
      procStart: localStart,
    },
    localStart,
  ),
);
check(
  "a much later Claude PID-map registration still uses procStart as identity",
  claudePidMapMatchesProcessStart(
    {
      startedAt: localStartMs + 5 * 60_000,
      procStart: localStart,
    },
    localStart,
  ),
);
check(
  "a backward clock correction cannot invalidate a matching procStart",
  claudePidMapMatchesProcessStart(
    {
      startedAt: localStartMs - 5000,
      procStart: localStart,
    },
    localStart,
  ),
);
check(
  "a mismatched Claude procStart cannot borrow a plausible registration time",
  !claudePidMapMatchesProcessStart(
    {
      startedAt: localStartMs + 999,
      procStart: "Wed Jul 29 17:55:19 2026",
    },
    localStart,
  ),
);
check(
  "a malformed present Claude PID map epoch cannot fall back to matching text",
  !claudePidMapMatchesProcessStart(
    {
      startedAt: "not-an-epoch",
      procStart: localStart,
    },
    localStart,
  ),
);
check(
  "a Claude registration timestamp alone cannot prove process identity",
  !claudePidMapMatchesProcessStart(
    { startedAt: localStartMs + 999 },
    localStart,
  ),
);
check(
  "an older local-text-only Claude PID map remains usable",
  claudePidMapMatchesProcessStart({ procStart: localStart }, localStart),
);
const utcStart = new Date(localStartMs)
  .toUTCString()
  .replace(/ GMT$/, "");
check(
  "an older UTC-text-only Claude PID map remains usable",
  claudePidMapMatchesProcessStart({ procStart: utcStart }, localStart),
);

finish("probe-agent-process");
