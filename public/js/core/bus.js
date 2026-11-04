// @ts-check
// core/bus.js — the FE event bus (4.28a). A module low in the import graph
// asks a module above it to act without importing it, so no new import cycle
// forms (probe-fe-layering (o) budgets the cycles that remain). The names are a
// frozen list: on() or emit() with any other name throws, so a typo fails at
// once, and probe-fe-layering (p) checks every literal use against the list.
//
// emit() calls the handlers synchronously in registration order and returns
// their return values, so a command event with one handler gives `[result]`
// (an async handler's promise can still be awaited, as the direct call it
// replaced could). A throw propagates to the emitter, as that call's would.
export const BUS_EVENTS = Object.freeze([
  // {terminalId} → Promise<outcome>; workspace.js handles it (openWorkspaceAtTerminal).
  "workspace:open-at-terminal",
  // {ref, options} → window.js setActiveWindow(ref, options).
  "window:activate",
  // {ref} → window.js promoteOrSwapWindow(ref).
  "window:promote-or-swap",
  // {ref} → window.js closeWindowRef(ref).
  "window:close",
  // no payload → window.js clearWindowPopOut() then focusWorkspace().
  "window:pop-in",
  // {message} → notifications/transport.js shows the sticky "Frontend error" toast.
  "fe-error:reported",
]);

const handlers = new Map(BUS_EVENTS.map((name) => [name, []]));

function handlersOf(name) {
  const list = handlers.get(name);
  if (!list) throw new Error(`core/bus: unknown event "${name}"`);
  return list;
}

// Subscribe; returns the unsubscribe function.
export function on(name, fn) {
  if (typeof fn !== "function") throw new TypeError(`core/bus: on("${name}") needs a function`);
  const list = handlersOf(name);
  list.push(fn);
  return () => {
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
}

export function emit(name, payload) {
  return [...handlersOf(name)].map((fn) => fn(payload));
}
