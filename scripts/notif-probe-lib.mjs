// Shared helpers for the notification-core probes (scripts/probe-notif-*.mjs).
// Reuses the terminal probe harness (bootProbeServer/check/finish) for server
// isolation and adds a WS notification client + HTTP command helpers.
//
// Probes boot with REPORT_VIEWER_NOTIF_TEST=1 (wires the manually-driven `test`
// connector + /api/notifications/_test/*) and REPORT_VIEWER_NOTIF_OS=0 +
// REPORT_VIEWER_NOTIF_OS_LOG=<file> so OS fires are recorded to a log instead
// of buzzing the machine during a test run.
import fsSync from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { bootProbeServer, scaledMs } from "./probe-lib.mjs";

export { check, finish, sleep } from "./probe-lib.mjs";

// Boot an isolated server with the notification test seam enabled. Returns the
// harness plus the OS-fire log path (probes assert on it). `opts` rides on to
// bootProbeServer (its `secrets` and `settings` seeds).
export async function bootNotifServer(extra = {}, opts = {}) {
  const osLogName = `os-fires-${process.pid}-${Math.floor(performance.now())}.log`;
  // The log lives under the harness state dir so shutdown() cleans it up; we
  // need the path before boot, so derive it the same way bootProbeServer does
  // is impossible (state dir is random) — instead point it at a tmp file we own.
  const osLog = path.join(
    process.env.TMPDIR || "/tmp",
    osLogName,
  );
  try {
    fsSync.writeFileSync(osLog, "");
  } catch {
    /* ignore */
  }
  const harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_NOTIF: "1",
      REPORT_VIEWER_NOTIF_TEST: "1",
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_NOTIF_OS_LOG: osLog,
      // No degraded-condition grace by default so the existing probes keep their
      // immediate-card assertions; the grace probe overrides this via `extra`.
      REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS: "0",
      // Disarm the sleep/wake evidence quarantine: probes drive sweeps at
      // arbitrary real-time gaps (a slow CI pause must not read as a suspension
      // and silently wipe/quarantine the very streaks under test). The wake
      // machinery has its own store-level probe with injected time.
      REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS: "0",
      // Pin "machine online" so degrade-card assertions hold on an offline box.
      REPORT_VIEWER_NOTIF_ONLINE_CHECK: "0",
      ...extra,
    },
    ...opts,
  });
  harness.osLog = osLog;
  harness.osFires = () => {
    try {
      return fsSync
        .readFileSync(osLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const baseShutdown = harness.shutdown.bind(harness);
  harness.shutdown = async () => {
    await baseShutdown();
    try {
      fsSync.rmSync(osLog, { force: true });
    } catch {
      /* ignore */
    }
  };
  return harness;
}

const base = (port) => `http://127.0.0.1:${port}`;

async function postJson(port, route, body) {
  const res = await fetch(`${base(port)}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

export const emit = (port, partials) =>
  postJson(port, "/api/notifications/_test/emit", { partials });
export const configureConnector = (port, body) =>
  postJson(port, "/api/notifications/_test/connector", body);
export const systemEmit = (port, body) =>
  postJson(port, "/api/notifications/_test/system", body);
export const forceSweep = (port) => postJson(port, "/api/notifications/_test/sweep", {});
export const ack = (port, body) => postJson(port, "/api/notifications/ack", body);
export const bulk = (port, body) => postJson(port, "/api/notifications/bulk", body);
export const reportError = (port, body) =>
  postJson(port, "/api/notifications/report-error", body);
export const registerRule = (port, body) =>
  postJson(port, "/api/notifications/_test/rule", body);
export const agentActivity = (port, id, state) =>
  postJson(port, "/api/notifications/_test/agent-activity", { id, state });
export const sourceCache = (port, source, data) =>
  postJson(port, "/api/notifications/_test/source-cache", { source, data });
export const setConfig = (port, body) => postJson(port, "/api/notifications/config", body);

export async function getStats(port) {
  const res = await fetch(`${base(port)}/api/notifications/_test/stats`);
  return res.json();
}

export async function getConfig(port) {
  const res = await fetch(`${base(port)}/api/notifications/config`);
  return res.json();
}

export async function getHistory(port) {
  const res = await fetch(`${base(port)}/api/notifications/history`);
  return res.json();
}

export async function listNotifs(port, query = "") {
  const res = await fetch(`${base(port)}/api/notifications${query ? `?${query}` : ""}`);
  return res.json();
}

// A WS notification client. Applies snapshot + deltas idempotently by id (the
// same contract the FE follows), so client.entities is the rendered truth.
export function connectNotif(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/notifications/socket`);
    const client = {
      ws,
      messages: [],
      alerts: [], // { id, alert } for every delta that carried an alert
      entities: new Map(),
      cursor: null,
      snapshotCount: 0,
      closed: new Promise((r) => ws.once("close", r)),
      send(obj) {
        ws.send(JSON.stringify(obj));
      },
      hello({ subscriptions = [], cursor = null, focused = false } = {}) {
        const got = this.waitFor((m) => m.type === "snapshot", 4000);
        this.send({ type: "hello", subscriptions, cursor, focused });
        return got;
      },
      // wait for a message matching predicate (checks already-received too)
      waitFor(predicate, ms = 4000) {
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            ws.off("message", onMsg);
            rej(new Error("waitFor timed out"));
          }, scaledMs(ms));
          const onMsg = () => {
            const hit = this.messages.find(predicate);
            if (hit) {
              clearTimeout(timer);
              ws.off("message", onMsg);
              res(hit);
            }
          };
          ws.on("message", onMsg);
        });
      },
      // wait until messages settle (no new message for quietMs) or maxMs
      // (scaled by PROBE_TIME_SCALE; quietMs never is)
      settle(quietMs = 250, maxMs = 3000) {
        return new Promise((res) => {
          const start = Date.now();
          let last = this.messages.length;
          const tick = setInterval(() => {
            const stable = this.messages.length === last;
            last = this.messages.length;
            if (stable || Date.now() - start > scaledMs(maxMs)) {
              clearInterval(tick);
              res();
            }
          }, quietMs);
        });
      },
      // Mirrors the FE notifCommand optimistic overlay + rollback-on-unacked
      // (§7): set local state, POST, and revert the local entity if the ack
      // fails (so a dismiss that never reached the server reappears).
      async optimisticCommand(id, command, { ackPath = "/api/notifications/ack" } = {}) {
        const entity = this.entities.get(id);
        const before = entity ? entity.state : null;
        if (entity) entity.state = command === "dismiss" ? "dismissed" : "read";
        try {
          const res = await fetch(`${base(port)}${ackPath}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, command, widgetId: "w" }),
          });
          if (!res.ok) throw new Error(`ack ${res.status}`);
          return { ok: true };
        } catch {
          const cur = this.entities.get(id);
          if (cur === entity && before != null) cur.state = before;
          return { ok: false };
        }
      },
      close() {
        ws.close();
        return this.closed;
      },
    };
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      client.messages.push(msg);
      if (msg.type === "snapshot") {
        client.cursor = msg.baseSeq;
        client.entities = new Map();
        for (const n of msg.notifications || []) client.entities.set(n.id, n);
        client.snapshotCount += 1;
      } else if (msg.type === "delta") {
        if (typeof msg.seq === "number") {
          client.cursor = Math.max(client.cursor || 0, msg.seq);
        }
        if (msg.removed) client.entities.delete(msg.notification.id);
        else client.entities.set(msg.notification.id, msg.notification);
        if (msg.alert) client.alerts.push({ id: msg.notification.id, alert: msg.alert });
      }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}
