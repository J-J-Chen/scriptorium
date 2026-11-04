// plugin-loader.js — the shell's plugin loader (phase 3 increment 3.4,
// docs/agents/plugins.md "The FE plugin host"). app.js calls loadPlugins once
// after the core boot. For each /api/config `plugins` entry whose state is
// "on", in the server's order, it adds the plugin's stylesheet, imports its
// client and calls activate(host) (the host scoped to that plugin, so every
// registration carries its id; host.features is the entry's features, 3.21)
// inside try/catch, its import + activate bounded
// by ACTIVATE_BOUND_MS: a failure (or the bound) is one error toast, a "failed"
// status and every entry it registered dropped (pluginHost.dropOwner, its chips
// and stylesheet removed), never a broken shell. plugins.ready settles, and the
// window event plugins:ready fires, once every activate settled. A server
// older than the field (no `plugins`) loads nothing: one notice, and ready at
// once. Chips the host records are built with widgets/chip.js and mounted in
// #topBarChips by order. Status for Settings (2.10): pluginHost.status().
// With /api/config `eventsSocket` (5.18), each host's events.subscribe reaches
// the page's events socket (events.js, 5.19); without it, it answers false
// and a plugin keeps its SSE stream.
import { pluginHost, ACTIVATE_BOUND_MS, OLD_SERVER_NOTICE, PLUGINS_READY_EVENT } from "./core/plugin-host.js";
import { reportError } from "./core/persistence.js";
import { subscribeEventsTopic } from "./events.js";
import { createChip } from "./widgets/chip.js";

let resolveReady;
export const plugins = {
  ready: new Promise((resolve) => {
    resolveReady = resolve;
  }),
};

let started = false;

// A client or stylesheet URL is the plugin's own /plugins/<id>/ asset (what the
// server's mount serves), nothing else.
function ownAsset(id, url, ext) {
  return typeof url === "string" && url.startsWith(`/plugins/${id}/`) && !url.includes("..") && url.endsWith(ext) ? url : null;
}

function mountChip(chip) {
  const slot = document.getElementById("topBarChips");
  if (!slot) return;
  let node;
  try {
    node = chip.build({ createChip });
    if (node && !(node instanceof Element)) node = node.root;
    if (!(node instanceof Element)) throw new Error(`chip ${chip.id}: build() returned no element`);
  } catch (error) {
    reportError(error, { title: `Couldn't build the ${chip.id} chip` });
    return;
  }
  node.dataset.chipOrder = String(chip.order);
  node.dataset.chipOwner = chip.owner;
  const after = [...slot.children].find((child) => Number(child.dataset.chipOrder) > chip.order);
  slot.insertBefore(node, after || null);
}

function settle() {
  pluginHost.markReady();
  const status = pluginHost.status();
  resolveReady(status);
  window.dispatchEvent(new CustomEvent(PLUGINS_READY_EVENT, { detail: status }));
}

async function loadOne(entry, subscribeEvents) {
  const { id } = entry;
  pluginHost.setPluginStatus(id, { state: "loading" });
  const styles = ownAsset(id, entry.styles, ".css");
  if (styles) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = styles;
    link.dataset.plugin = id;
    document.head.append(link);
  }
  if (entry.client == null) {
    pluginHost.setPluginStatus(id, { state: "active" });
    return;
  }
  try {
    const client = ownAsset(id, entry.client, ".js");
    if (!client) throw new Error(`its client ${JSON.stringify(entry.client)} is not under /plugins/${id}/`);
    let timer;
    const bound = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`it did not load within ${ACTIVATE_BOUND_MS / 1000}s`)), ACTIVATE_BOUND_MS);
    });
    try {
      await Promise.race([bound, (async () => {
        const module = await import(client);
        if (typeof module.activate !== "function") throw new Error("its client exports no activate(host)");
        await module.activate(pluginHost.forOwner(id, { features: entry.features, subscribeEvents }));
      })()]);
    } finally {
      clearTimeout(timer);
    }
    pluginHost.setPluginStatus(id, { state: "active" });
  } catch (error) {
    const message = String(error?.message || error);
    const dropped = pluginHost.dropOwner(id);
    for (const node of document.querySelectorAll(`#topBarChips > [data-chip-owner="${id}"], link[data-plugin="${id}"]`)) node.remove();
    pluginHost.setPluginStatus(id, { state: "failed", error: message, dropped });
    reportError(message, { title: `Couldn't load the ${id} integration` });
  }
}

export async function loadPlugins(config) {
  if (started) return plugins.ready;
  started = true;
  pluginHost.chips.onAdd(mountChip);
  const list = config?.plugins;
  if (!Array.isArray(list)) {
    pluginHost.noteNotice(OLD_SERVER_NOTICE);
    settle();
    return plugins.ready;
  }
  const subscribeEvents = config.eventsSocket === true ? subscribeEventsTopic : null;
  for (const entry of list) {
    if (!entry || entry.state !== "on" || typeof entry.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(entry.id)) continue;
    await loadOne(entry, subscribeEvents);
  }
  settle();
  return plugins.ready;
}
