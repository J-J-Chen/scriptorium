// Fixture: the sync-path readers (S12), every one synchronous, with the
// parsers they return through; scheduleRetry, a timer-driven retry, may await
// and may call an *Async variant.
import { execFileSync } from "node:child_process";

let snapshot = null;

export function processTreeSnapshot() {
  snapshot ??= execFileSync("ps", ["-axo", "pid,ppid,command"], { encoding: "utf8" });
  return snapshot;
}

export function parseCodexThreadState(output) {
  return output ? { sessionId: output } : null;
}

export function readCodexThreadState(sessionId) {
  return parseCodexThreadState(sessionId);
}

export function codexResumeFromOpenFiles(session, openFiles) {
  return openFiles.includes(session.id) ? session.id : null;
}

export function discoverCodexResume(session) {
  return codexResumeFromOpenFiles(session, processTreeSnapshot());
}

export async function discoverCodexResumeAsync(session, read) {
  return codexResumeFromOpenFiles(session, await read());
}

// An *Async variant called where the seeding reads its answer: no await, so
// only its name tells (its Promise is truthy).
export async function bootstrapExistingAgentResumeAsync(session) {
  return discoverExistingAgentResume(session);
}

export function cursorResumeFromOpenFiles(session, openFiles) {
  return codexResumeFromOpenFiles(session, openFiles);
}

export function discoverCursorResume(session) {
  return cursorResumeFromOpenFiles(session, processTreeSnapshot());
}

export function claudePidMapRecord(pid) {
  return pid ? { pid } : null;
}

export function trustedClaudePidMapRecord(record, start) {
  return record && start ? record : null;
}

export function claudeResumeFromRecord(record) {
  return record?.sessionId ?? null;
}

export const discoverClaudeResume = (session) => claudeResumeFromRecord(readTrustedClaudePidMap(session.pid));

export function readTrustedClaudePidMap(pid) {
  return trustedClaudePidMapRecord(claudePidMapRecord(pid), "start");
}

export function discoverExistingAgentResume(session) {
  return discoverCodexResume(session) || discoverCursorResume(session) || discoverClaudeResume(session);
}

export function bootstrapExistingAgentResume(session) {
  return discoverExistingAgentResume(session);
}

export function seedLiveAgentResumeClaims(sessions) {
  return sessions.filter((session) => bootstrapExistingAgentResumeAsync(session));
}

export const hooks = {
  recordAgentResumeHook(session, payload) {
    return Boolean(readCodexThreadState(payload.session_id) || session);
  },
};

export async function scheduleRetry(wait) {
  await wait();
  await discoverCodexResumeAsync({ id: "fixture" }, wait);
  return seedLiveAgentResumeClaims([]);
}
