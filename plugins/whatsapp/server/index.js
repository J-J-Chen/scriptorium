// plugins/whatsapp/server/index.js — the whatsapp plugin's server entry (phase
// 3 increment 3.6; server.js held the reader, both routes and the connector
// wiring until then). register(ctx) builds the reader (reader.js) over the
// store paths, serves GET /api/whatsapp/unread and POST /api/whatsapp/open, and
// registers the notification connector (connector.js). Off, both routes answer
// the host's 503 stub, which the chip reads as "keep the last snapshot"
// (hidden with none).
import os from "node:os";
import path from "node:path";
import { createWhatsappConnector } from "./connector.js";
import { createWhatsappReader, runWhatsappOpen, whatsappOpenArgs, WHATSAPP_OPEN_TARGETS } from "./reader.js";

// WhatsApp for Mac's own store and shared prefs, or the rows' fixture paths
// (config.js's WHATSAPP_DB_PATH and WHATSAPP_PREFS_PATH until 3.6).
export function storePaths(value, home = os.homedir()) {
  const container = path.join(home, "Library", "Group Containers", "group.net.whatsapp.WhatsApp.shared");
  return {
    dbPath: value("integrations.whatsapp.dbPath") || path.join(container, "ChatStorage.sqlite"),
    prefsPath: value("integrations.whatsapp.prefsPath") ||
      path.join(container, "Library", "Preferences", "group.net.whatsapp.WhatsApp.shared.plist"),
  };
}

export function register(ctx) {
  const readRow = (key) => ctx.config.value(key);
  const execFileImpl = (file, args, options) => ctx.platform.execAsync(file, args, options);
  // One reader: the chip's polls and the connector share its single-flight
  // cache, one sqlite3 read per ~5s at most. Probe seams:
  // REPORT_VIEWER_WHATSAPP_APP_RUNNING=1|0 pins the "is WhatsApp running"
  // answer; REPORT_VIEWER_WHATSAPP_OPEN_LOG records `open` argv instead of
  // launching anything.
  const reader = createWhatsappReader({
    ...storePaths(readRow),
    execFileImpl,
    log: ctx.logger,
    // The row has no default: unset is null (detect with pgrep).
    appRunningOverride: readRow("integrations.whatsapp.appRunning") ?? null,
  });
  const WHATSAPP_OPEN_LOG = readRow("integrations.whatsapp.openLog") || "";

  ctx.router.get("/api/whatsapp/unread", async (req, res) => {
    const snapshot = await reader.read({ fresh: req.query.fresh === "1" });
    res.json({ enabled: true, ...snapshot });
  });

  // Opens a chat ({jid}: phone-number DMs deep-link; groups/@lid just activate
  // the app), the app itself ({target:"app"}) or the Full Disk Access pane
  // ({target:"privacy"}). A jid must be in the current snapshot, so the FE
  // can't drive `open` with an arbitrary URL. JSON-only (ctx.router.postJson):
  // a JSON POST is never a CORS "simple" request, so another website can't
  // launch WhatsApp with a preflight-free form/text POST. A refusal is the
  // HTTP kit's envelope {ok:false, code, error} (4.5b; the texts are the old
  // ones): 415 json-required, 400 invalid_request | invalid_target, 404
  // chat_not_found (the chip re-opens the app on a 404), 500 open_failed.
  ctx.router.postJson("/api/whatsapp/open", async (req, res) => {
    const body = req.body;
    // postJson checked the Content-Type; a JSON array is still no object.
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(415).json({ ok: false, code: "json-required", error: "expected a JSON body" });
      return;
    }
    const jid = body.jid ?? null;
    const target = body.target ?? null;
    if ((jid == null) === (target == null)) {
      res.status(400).json({ ok: false, code: "invalid_request", error: "provide exactly one of jid or target" });
      return;
    }
    if (target != null && !WHATSAPP_OPEN_TARGETS.includes(target)) {
      res.status(400).json({ ok: false, code: "invalid_target", error: "unknown target" });
      return;
    }
    if (jid != null && (typeof jid !== "string" || !reader.findChat(jid))) {
      res.status(404).json({ ok: false, code: "chat_not_found", error: "unknown chat" });
      return;
    }
    try {
      await runWhatsappOpen(whatsappOpenArgs({ jid, target }), { execFileImpl, logPath: WHATSAPP_OPEN_LOG });
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, code: "open_failed", error: error?.message || "open failed" });
    }
  });

  // The connector reads the same cache (each read stamps checkedAt for the
  // degrade watchdog); registerConnector answers false with the store off
  // (REPORT_VIEWER_NOTIF=0), and there is nothing more to do then.
  ctx.notifications.registerSource({ id: "whatsapp", dndBell: false });
  ctx.notifications.registerConnector(createWhatsappConnector({
    read: () => reader.read(),
    getEntity: (id) => ctx.notifications.get(id),
  }));
}
