// plugins/wechat/server/index.js — the wechat plugin's server entry (phase 3
// increment 3.7; server.js held the reader and both routes until then).
// register(ctx) builds the reader (reader.js) and serves GET
// /api/wechat/unread and POST /api/wechat/open. Off, both routes answer the
// host's 503 stub, which the chip reads as "keep the last snapshot" (hidden
// with none).
import { createWechatReader, openWechat, wechatFixtureSource } from "./reader.js";

// Where a fixture boot records the chip's `open` (config.js's
// wechatOpenLogPath until 3.7): the row when set, else the state dir's
// wechat-open.log under a fixture, else nowhere (a real launch). `statePath` is
// ctx.statePath (the manifest's stateFiles keep the name at the root).
export function openLogPath(value, statePath) {
  const explicit = value("integrations.wechat.openLogPath");
  if (explicit) return explicit;
  return value("integrations.wechat.fixturePath") ? statePath("wechat-open.log") : "";
}

export function register(ctx) {
  const readRow = (key) => ctx.config.value(key);
  const execFileImpl = (file, args, options) => ctx.platform.execAsync(file, args, options);
  // One lsappinfo read per ~5s (1s for a focus or click re-read). Probe seams:
  // REPORT_VIEWER_WECHAT_FIXTURE stands in for lsappinfo and the app bundle;
  // the open log records `open` argv instead of launching anything, and always
  // does under a fixture.
  const fixturePath = readRow("integrations.wechat.fixturePath") || "";
  const reader = createWechatReader({
    ...(fixturePath ? wechatFixtureSource(fixturePath) : { execFileImpl }),
    log: ctx.logger,
  });
  const WECHAT_OPEN_LOG = openLogPath(readRow, (name) => ctx.statePath(name));

  ctx.router.get("/api/wechat/unread", async (req, res) => {
    const snapshot = await reader.read({ fresh: req.query.fresh === "1" });
    res.json({ enabled: true, ...snapshot });
  });

  // Brings WeChat forward. JSON-only (ctx.router.postJson) with the body
  // {target:"app"}: a JSON POST is never a CORS "simple" request, so another
  // website can't launch WeChat with a preflight-free form/text POST. A refusal
  // is the HTTP kit's envelope {ok:false, code, error} (4.5b; the texts are the
  // old ones): 415 json-required, 400 invalid_target, 500 open_failed.
  ctx.router.postJson("/api/wechat/open", async (req, res) => {
    const body = req.body;
    // postJson checked the Content-Type; a JSON array is still no object.
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(415).json({ ok: false, code: "json-required", error: "expected a JSON body" });
      return;
    }
    if (body.target !== "app") {
      res.status(400).json({ ok: false, code: "invalid_target", error: "unknown target" });
      return;
    }
    try {
      await openWechat({ execFileImpl, logPath: WECHAT_OPEN_LOG });
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, code: "open_failed", error: error?.message || "open failed" });
    }
  });
}
