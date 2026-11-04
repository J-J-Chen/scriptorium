// @ts-check
// core/instance-badge.js — import-free leaf behind the top bar's instance pill
// (#instanceBadge, phase 1 increment 1.3). /api/config `instance` says which
// instance served this page (config.js resolveInstanceMode): its mode
// (primary|dev|probe), how that was decided (source env|inferred|invalid) and
// why (reason, which names a key, never a value).
//
//   instanceBadgeModel(config, { port }): pure; null (no pill) unless the mode
//     is dev. Primary is the normal case, a probe page is a test's, and a
//     config with no `instance` comes from a server older than the field. A dev
//     pill reads `dev :<port>` (the page's own port: the server serves it), or
//     `isolated` when the mode was inferred (MODE unset, not the default state
//     dir on :3777); its title gives the reason, what is off here and the fix
//     for a main server that landed here by mistake.
//   renderInstanceBadge(el, model): shows the model, or hides the pill.
//
// "What is off" is read from the config, never assumed: live Slack and the
// Restart button are off on every dev instance, but the leak sweep keeps the
// default-state-dir arm when the mode is inferred or invalid (config.js
// leakSweepDefault), so it is listed off only when `features.leakSweep` is
// false, said to run when it is true, and left out when the field is missing.

const FIX =
  "If this is your main server, set SCRIPTORIUM_MODE=primary in its service env " +
  "(the launchd plist or the shell, never .env.local).";

function offLine(leakSweep) {
  if (leakSweep === false) return "Off by default on a dev instance: live Slack, the leak sweep and the Restart button.";
  const base = "Off by default on a dev instance: live Slack and the Restart button.";
  return leakSweep === true ? `${base} The leak sweep runs here.` : base;
}

export function instanceBadgeModel(config, { port = "" } = {}) {
  const instance = config && typeof config === "object" ? config.instance : null;
  if (!instance || typeof instance !== "object" || instance.mode !== "dev") return null;
  const inferred = instance.source === "inferred";
  const portText = /^\d+$/.test(String(port ?? "")) ? String(port) : "";
  const text = inferred ? "isolated" : portText ? `dev :${portText}` : "dev";
  const reason = typeof instance.reason === "string" ? instance.reason.trim() : "";
  const lead = inferred ? "Isolated instance" : "Dev instance";
  const features = config.features && typeof config.features === "object" ? config.features : {};
  return { text, title: [reason ? `${lead}: ${reason}.` : `${lead}.`, offLine(features.leakSweep), FIX].join("\n") };
}

export function renderInstanceBadge(el, model) {
  if (!el) return;
  el.textContent = model ? model.text : "";
  if (model) el.title = model.title;
  else el.removeAttribute("title");
  el.hidden = !model;
}
