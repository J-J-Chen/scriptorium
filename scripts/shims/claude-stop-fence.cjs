#!{{NODE}}
"use strict";
const fs = require("node:fs");
let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  try {
    const payload = JSON.parse(body);
    const transcriptPath = typeof payload?.transcript_path === "string"
      ? payload.transcript_path
      : "";
    if (payload?.hook_event_name === "Stop" && transcriptPath) {
      const fd = fs.openSync(transcriptPath, "r");
      try {
        const bytes = fs.fstatSync(fd).size;
        if (Number.isSafeInteger(bytes) && bytes >= 0) {
          payload._report_viewer_transcript_bytes = bytes;
          body = JSON.stringify(payload);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Preserve malformed/missing-path bodies byte-for-byte; the server
    // fails closed on stale-task recovery without a validated boundary.
  }
  process.stdout.write(body);
});
