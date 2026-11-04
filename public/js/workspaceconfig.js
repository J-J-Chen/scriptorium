// workspaceconfig.js — the workspace settings popup (⚙️ button / ,p chord).
// Edits the ACTIVE workspace's name and base terminal dir, and runs the fields
// registered on the FE plugin host's workspaceConfig registry (3.5: the legacy
// tickets field, workspace-config-fields.js; since 3.13 the report-watcher
// plugin's auto-open toggle, which builds its row in the popup's plugin slot).
// Mirrors the file picker's modal contract: hidden-toggled overlay, own keyboard
// (the global router early-returns while open), Escape + click-outside to close.
// All mutations route through workspace.updateWorkspaceConfig (optimistic +
// rollback), so this module holds no persistence of its own.

import {
  workspaceConfigEl,
  workspaceConfigCloseEl,
  workspaceConfigNameEl,
  workspaceConfigBaseDirEl,
  workspaceConfigBaseDirBrowseEl,
  workspaceConfigDirPathEl,
  workspaceConfigDirTerminalEl,
  workspaceConfigDirCopyEl,
  workspaceConfigButtonEl,
  workspaceConfigPluginFieldsEl,
} from "./core/dom.js";
import { workspaceSlice } from "./core/state.js";
import { setStatus, reportError } from "./core/persistence.js";
import { findWorkspace, activeWorkspace } from "./model/workspaces.js";
import { updateWorkspaceConfig } from "./workspace.js";
import { createTerminalForActiveWorkspace } from "./terminals.js";
import { openDirectoryPicker } from "./picker.js";
import { focusWorkspace } from "./window.js";
import { GEAR_GLYPH } from "./devicons.js";
import { pluginHost } from "./core/plugin-host.js";

// The workspace the popup is editing, captured at open so a background delta
// can't retarget an in-flight edit. Null while the popup is closed.
let configKey = null;

function currentWorkspace() {
  return configKey ? findWorkspace(configKey) : null;
}

// What a registered field gets (workspace-config-fields.js has the contract).
const fieldCtx = Object.freeze({
  workspace: () => currentWorkspace(),
  update: (key, patch) => updateWorkspaceConfig(key, patch),
  setStatus: (text) => setStatus(text),
  config: () => workspaceSlice.get().config,
  // The boxless body slot a field with no markup in index.html appends its row to.
  slot: () => workspaceConfigPluginFieldsEl,
});

// Each registered field, in order: setup once (its first open), then `name`.
// A plugin's field that throws is reported and skipped; a legacy one throws as
// it did when it was inline.
const setUpFields = new WeakSet();
function runFields(name) {
  for (const field of pluginHost.workspaceConfig.list()) {
    const run = () => {
      if (!setUpFields.has(field)) {
        setUpFields.add(field);
        field.setup?.(fieldCtx);
      }
      field[name]?.(fieldCtx);
    };
    if (field.owner === "legacy") {
      run();
      continue;
    }
    try {
      run();
    } catch (error) {
      reportError(error, { title: `Workspace setting "${field.id}" failed` });
    }
  }
}

// Ask the server for the workspace's own dedicated folder. The path is derived
// server-side from the opaque id (the FE never builds workspace paths); create:true
// mkdirs it so it exists before we hand it to a terminal / the clipboard.
async function fetchHomeDir(key, create) {
  const res = await fetch("/api/workspaces/home-dir", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: key, create: Boolean(create) }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload.path) {
    throw new Error(payload.error || "Could not resolve the workspace folder.");
  }
  return payload.path;
}

// Open the workspace's own dedicated folder in a new terminal (server resolves +
// mkdirs the cwd via the "home" target). Close the popup first so the new terminal
// is visible and the focus guard goes inert before the spawn moves focus.
function openHomeDirTerminal() {
  closeWorkspaceConfig();
  createTerminalForActiveWorkspace({ type: "home" }).catch((error) =>
    reportError(error, { title: "Couldn't create a terminal" }),
  );
}

// Copy the workspace folder's absolute path (creating it first, so it's a real dir
// the moment it's pasted into a terminal / handed to an agent).
function copyHomeDirPath() {
  const key = configKey;
  if (!key) return;
  fetchHomeDir(key, true)
    .then((path) => navigator.clipboard.writeText(path).then(() => setStatus(`Copied ${path}`)))
    .catch((error) => setStatus(error.message || "Copy failed"));
}

function saveName() {
  const workspace = currentWorkspace();
  if (!workspace) return;
  const name = workspaceConfigNameEl.value;
  if ((name.trim() || "[NEW]") === workspace.title) return; // unchanged
  updateWorkspaceConfig(workspace.key, { name });
}

function saveBaseDir() {
  const workspace = currentWorkspace();
  if (!workspace) return;
  const dir = workspaceConfigBaseDirEl.value.trim();
  if (dir === (workspace.baseTerminalDir || "")) return; // unchanged
  updateWorkspaceConfig(workspace.key, { baseTerminalDir: dir });
}

// Pick the base terminal dir via the file picker (directory mode). The config
// popup and the picker are both full-screen modals, so close this one first and
// reopen it afterward (every field auto-saves, so nothing is lost).
function browseBaseDir() {
  const workspace = currentWorkspace();
  if (!workspace) return;
  const key = workspace.key;
  const startDir =
    workspaceConfigBaseDirEl.value.trim() ||
    workspace.baseTerminalDir ||
    workspaceSlice.get().config?.defaultDir ||
    workspaceSlice.get().config?.homeDir ||
    "";
  closeWorkspaceConfig();
  openDirectoryPicker({
    startDir,
    onPick: (dir) => {
      updateWorkspaceConfig(key, { baseTerminalDir: dir });
      showWorkspaceConfig(); // reopen with the chosen dir filled in
    },
    onCancel: () => showWorkspaceConfig(), // return the user to where they were
  }).catch((error) => setStatus(error.message));
}

export function showWorkspaceConfig() {
  if (!workspaceConfigEl.hidden) return;
  const workspace = activeWorkspace();
  if (!workspace?.isServer) {
    setStatus("Open a workspace first");
    return;
  }
  configKey = workspace.key;
  workspaceConfigNameEl.value = workspace.title === "[NEW]" ? "" : workspace.title || "";
  workspaceConfigBaseDirEl.value = workspace.baseTerminalDir || "";
  // Placeholder shows the default base dir so an empty field reads as "default".
  const defaultDir = workspaceSlice.get().config?.defaultDir || workspaceSlice.get().config?.homeDir || "";
  workspaceConfigBaseDirEl.placeholder = defaultDir ? `${defaultDir} (default)` : "(default)";
  // Show the workspace's own folder path (derived server-side; don't create it just
  // for a look — create happens on Copy path / Open in terminal). Guard the async
  // fill against the popup being closed / retargeted while the fetch is in flight.
  workspaceConfigDirPathEl.textContent = "…";
  workspaceConfigDirPathEl.title = "";
  fetchHomeDir(workspace.key, false)
    .then((path) => {
      if (configKey !== workspace.key) return;
      workspaceConfigDirPathEl.textContent = path;
      workspaceConfigDirPathEl.title = path;
    })
    .catch(() => {
      if (configKey !== workspace.key) return;
      workspaceConfigDirPathEl.textContent = "";
    });
  runFields("show");
  workspaceConfigEl.hidden = false;
  requestAnimationFrame(() => {
    // A route away can close the popup again before this opening frame (for
    // example Shift+Y from the directory picker). Never let a hidden input steal
    // focus back from the destination selected in the meantime.
    if (workspaceConfigEl.hidden) return;
    workspaceConfigNameEl.focus();
    workspaceConfigNameEl.select();
  });
}

export function closeWorkspaceConfig() {
  if (workspaceConfigEl.hidden) return;
  saveName(); // flush pending edits (blur won't always fire before close)
  saveBaseDir();
  runFields("close");
  workspaceConfigEl.hidden = true;
  configKey = null;
  focusWorkspace();
}

export function toggleWorkspaceConfig() {
  if (workspaceConfigEl.hidden) showWorkspaceConfig();
  else closeWorkspaceConfig();
}

export function setupWorkspaceConfig() {
  // Match the trigger button to the picker's Nerd Font glyph (was the ⚙️ emoji),
  // exactly as setupPicker() does for the folder button.
  workspaceConfigButtonEl.textContent = GEAR_GLYPH;
  workspaceConfigButtonEl.classList.add("nf");

  workspaceConfigCloseEl.addEventListener("click", () => closeWorkspaceConfig());

  // Enter in the title field commits the name AND closes the popup — a rename is
  // "done" the moment you press Enter, like a native dialog (closeWorkspaceConfig
  // flushes every field first). The ticket input's own <form> submit keeps Enter
  // = add-a-ticket (workspace-config-fields.js); only these plain single-line
  // fields close.
  workspaceConfigNameEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      // Consume it: this Enter closed the popup, so it must not also bubble to the
      // global router (where bare Enter now pops the active window out/back).
      event.stopPropagation();
      closeWorkspaceConfig();
    }
  });
  workspaceConfigNameEl.addEventListener("blur", saveName);

  workspaceConfigBaseDirEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      closeWorkspaceConfig();
    }
  });
  workspaceConfigBaseDirEl.addEventListener("blur", saveBaseDir);

  workspaceConfigBaseDirBrowseEl.addEventListener("click", browseBaseDir);

  workspaceConfigDirTerminalEl.addEventListener("click", openHomeDirTerminal);
  workspaceConfigDirCopyEl.addEventListener("click", copyHomeDirPath);

  // The popup owns the keyboard while open (the global router early-returns on
  // !workspaceConfigEl.hidden). Escape closes; a click on the dimmed backdrop
  // (target === overlay, not a child) closes.
  workspaceConfigEl.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeWorkspaceConfig();
    }
  });
  workspaceConfigEl.addEventListener("mousedown", (event) => {
    if (event.target === workspaceConfigEl) closeWorkspaceConfig();
  });

  // Focus ownership: while the popup is open the cursor belongs on the title (the
  // request — "opening settings should put cursor on title"). showWorkspaceConfig
  // focuses it, but the popup is opened from contended paths (a new workspace's
  // create→sync→openWorkspace, or a background render/focusWorkspace that runs a
  // beat later) that can steal focus back to the terminal / keyboardSink and win
  // the race. So if focus escapes OUTSIDE the panel while it's open, pull it back
  // to the title. In-panel moves (ticket input, checkbox, Browse…) are left
  // alone, and the guard is inert once hidden (the Browse→picker handoff closes
  // the popup first, so it never fights the picker).
  document.addEventListener("focusin", (event) => {
    if (workspaceConfigEl.hidden) return;
    if (workspaceConfigEl.contains(event.target)) return;
    workspaceConfigNameEl.focus();
  });
}
