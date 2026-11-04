// toolframe.js — embedded browser tabs (per-workspace) with an editable address
// bar, back/forward/refresh/close. Opens a blank tab you can type a URL into.

import { workspaceSlice, toolFrames } from "./core/state.js";
import { asUrl, randomId } from "./core/util.js";
import { setStatus } from "./core/persistence.js";
import { toolFrameOverlayEl, toolFrameHostEl, toolFrameTabsEl, toolFrameNewTabButtonEl, toolFrameBackButtonEl, toolFrameForwardButtonEl, toolFrameRefreshButtonEl, toolFrameAddressInputEl, toolFrameCloseButtonEl } from "./core/dom.js";
import { focusWorkspace } from "./window.js";

// A blank tab — the address bar starts empty and focused so you can type a URL.
const BLANK_URL = "about:blank";

// Fallback frame key when no workspace is active (flag-off / nothing open) so
// `,t` still opens a usable browser instead of bailing.
const FALLBACK_FRAME_KEY = "__toolframe__";

// The workspace whose tool frame is open (null: none).
let toolFrameOpenPath = null;

function isBlankUrl(url) {
  return !url || url === BLANK_URL || url === "about:blank";
}

function toolFrameTabTitle(url, index) {
  if (isBlankUrl(url)) return "New tab";
  try {
    const parsed = new URL(url);
    const pathLabel = parsed.pathname === "/" ? parsed.host : parsed.pathname.split("/").filter(Boolean).slice(-2).join("/");
    return pathLabel || `Tab ${index + 1}`;
  } catch {
    return `Tab ${index + 1}`;
  }
}

// Turn whatever the user typed into the address bar into a navigable URL.
// Anything with an explicit scheme (http://, https://, file://, about:, data:,
// blob:, mailto:) is used as-is; a bare host/path defaults to https — matching a
// real browser's omnibox (`localhost:3000` stays typeable via `http://`).
function normalizeAddress(raw) {
  const value = (raw || "").trim();
  if (!value) return null;
  if (/^[a-z][\w+.-]*:\/\//i.test(value) || /^(about|data|blob|mailto):/i.test(value)) {
    return asUrl(value);
  }
  return asUrl(`https://${value}`);
}

function getToolFrameCurrentUrl(tab) {
  if (!tab) return null;

  try {
    return tab.frame.contentWindow?.location.href || tab.frame.src || tab.url;
  } catch {
    return tab.frame.src || tab.url;
  }
}

function createToolFrameWorkspace() {
  return {
    tabs: [],
    activeTabId: null,
  };
}

function createToolFrameTab(workspaceKey, url, title = "") {
  let workspace = toolFrames.get(workspaceKey);
  if (!workspace) {
    workspace = createToolFrameWorkspace();
    toolFrames.set(workspaceKey, workspace);
  }

  const id = randomId("tool-tab");
  const frame = document.createElement("iframe");
  frame.className = "tool-frame";
  frame.title = title || toolFrameTabTitle(url, workspace.tabs.length);
  frame.src = url;
  frame.allow = "clipboard-read; clipboard-write";
  frame.hidden = true;

  const tab = {
    id,
    frame,
    title: frame.title,
    url,
  };

  frame.addEventListener("load", () => {
    const currentUrl = getToolFrameCurrentUrl(tab);
    if (currentUrl) {
      tab.url = currentUrl;
      tab.title = toolFrameTabTitle(currentUrl, workspace.tabs.indexOf(tab));
    }
    renderToolFrameTabs();
    // Reflect same-origin navigations in the address bar (cross-origin reads
    // throw and fall back to the last src — same limitation a sandbox imposes).
    if (workspaceKey === toolFrameOpenPath && tab.id === workspace.activeTabId) {
      syncAddressBar();
    }
  });

  toolFrameHostEl.append(frame);
  workspace.tabs.push(tab);
  workspace.activeTabId = id;
  return tab;
}

function activeToolFrameWorkspace() {
  const key = toolFrameOpenPath;
  return key ? toolFrames.get(key) || null : null;
}

function activeToolFrameTab() {
  const workspace = activeToolFrameWorkspace();
  if (!workspace) return null;
  return workspace.tabs.find((tab) => tab.id === workspace.activeTabId) || workspace.tabs[0] || null;
}

function hideInactiveToolFrames(activeKey) {
  for (const [key, workspace] of toolFrames.entries()) {
    for (const tab of workspace.tabs) {
      tab.frame.hidden = key !== activeKey || tab.id !== workspace.activeTabId;
    }
  }
}

function setActiveToolFrameTab(workspaceKey, tabId) {
  const workspace = toolFrames.get(workspaceKey);
  if (!workspace?.tabs.some((tab) => tab.id === tabId)) return;

  workspace.activeTabId = tabId;
  hideInactiveToolFrames(workspaceKey);
  renderToolFrameTabs();
  syncAddressBar();
  activeToolFrame()?.focus();
}

function closeToolFrameTab(workspaceKey, tabId) {
  const workspace = toolFrames.get(workspaceKey);
  if (!workspace) return;

  const index = workspace.tabs.findIndex((tab) => tab.id === tabId);
  if (index < 0) return;

  const [tab] = workspace.tabs.splice(index, 1);
  tab.frame.remove();

  if (!workspace.tabs.length) {
    toolFrames.delete(workspaceKey);
    if (toolFrameOpenPath === workspaceKey) {
      closeToolFrame();
    }
    return;
  }

  if (workspace.activeTabId === tabId) {
    const nextIndex = Math.min(index, workspace.tabs.length - 1);
    workspace.activeTabId = workspace.tabs[nextIndex].id;
  }

  if (toolFrameOpenPath === workspaceKey) {
    hideInactiveToolFrames(workspaceKey);
    renderToolFrameTabs();
    syncAddressBar();
  }
}

function renderToolFrameTabs() {
  toolFrameTabsEl.innerHTML = "";
  const workspaceKey = toolFrameOpenPath;
  const workspace = activeToolFrameWorkspace();
  if (!workspaceKey || !workspace) return;

  const fragment = document.createDocumentFragment();
  workspace.tabs.forEach((tab, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tool-frame-tab";
    button.classList.toggle("active", tab.id === workspace.activeTabId);
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", tab.id === workspace.activeTabId ? "true" : "false");
    button.title = getToolFrameCurrentUrl(tab) || tab.url;

    const label = document.createElement("span");
    label.className = "tool-frame-tab-label";
    label.textContent = tab.title || toolFrameTabTitle(tab.url, index);

    const close = document.createElement("span");
    close.className = "tool-frame-tab-close";
    close.textContent = "X";
    close.setAttribute("role", "button");
    close.setAttribute("aria-label", "Close iframe tab");
    close.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeToolFrameTab(workspaceKey, tab.id);
    });

    button.append(label, close);
    button.addEventListener("click", () => setActiveToolFrameTab(workspaceKey, tab.id));
    fragment.append(button);
  });

  toolFrameTabsEl.append(fragment);
}

function openNewToolFrameTab() {
  const workspaceKey = toolFrameOpenPath;
  if (!workspaceKey) {
    setStatus("Open the browser first");
    return;
  }

  createToolFrameTab(workspaceKey, BLANK_URL, "New tab");
  hideInactiveToolFrames(workspaceKey);
  renderToolFrameTabs();
  syncAddressBar();
  setStatus("New tab");
  window.setTimeout(focusAddressBar, 0);
}

export function openToolFrame() {
  const workspaceKey = workspaceSlice.get().activeWorkspaceKey || FALLBACK_FRAME_KEY;
  let workspace = toolFrames.get(workspaceKey);

  if (!workspace?.tabs.length) {
    // Open a blank tab you can type a URL into (one embedded browser per workspace).
    createToolFrameTab(workspaceKey, BLANK_URL, "New tab");
    workspace = toolFrames.get(workspaceKey);
  }

  toolFrameOpenPath = workspaceKey;
  hideInactiveToolFrames(workspaceKey);
  renderToolFrameTabs();
  syncAddressBar();
  toolFrameOverlayEl.hidden = false;
  setStatus("Browser");
  // Blank tabs land in the address bar ready to type; a loaded page takes focus.
  window.setTimeout(() => {
    if (isBlankUrl(activeToolFrameTab()?.url)) focusAddressBar();
    else activeToolFrame()?.focus();
  }, 0);
}

function closeToolFrame() {
  toolFrameOverlayEl.hidden = true;
  toolFrameOpenPath = null;
  focusWorkspace();
}

function activeToolFrame() {
  return activeToolFrameTab()?.frame || null;
}

function navigateToolFrameHistory(delta) {
  const frame = activeToolFrame();
  if (!frame) return;

  try {
    frame.contentWindow?.history.go(delta);
    setStatus(delta < 0 ? "Back" : "Forward");
  } catch {
    setStatus("Browser blocked history navigation");
  }
}

function refreshToolFrame() {
  const frame = activeToolFrame();
  if (!frame) return;

  try {
    frame.contentWindow?.location.reload();
  } catch {
    // eslint-disable-next-line no-self-assign -- re-setting src reloads a frame whose location is cross-origin
    frame.src = frame.src;
  }
}

// What to show in the address bar for a tab — blank for an empty tab so it reads
// as "type a URL here", the live (or last-known) URL otherwise.
function addressBarDisplayUrl(tab) {
  if (!tab) return "";
  const url = getToolFrameCurrentUrl(tab) || tab.url;
  return isBlankUrl(url) ? "" : url;
}

function syncAddressBar() {
  // Don't clobber what the user is mid-typing.
  if (document.activeElement === toolFrameAddressInputEl) return;
  toolFrameAddressInputEl.value = addressBarDisplayUrl(activeToolFrameTab());
}

function focusAddressBar() {
  toolFrameAddressInputEl.focus();
  toolFrameAddressInputEl.select();
}

function navigateAddressBar() {
  const tab = activeToolFrameTab();
  if (!tab) return;

  const url = normalizeAddress(toolFrameAddressInputEl.value);
  if (!url) {
    setStatus("Enter a valid URL");
    return;
  }

  tab.url = url;
  tab.title = toolFrameTabTitle(url, 0);
  tab.frame.src = url;
  renderToolFrameTabs();
  toolFrameAddressInputEl.blur();
  window.setTimeout(() => activeToolFrame()?.focus(), 0);
}

toolFrameNewTabButtonEl.addEventListener("click", openNewToolFrameTab);

toolFrameBackButtonEl.addEventListener("click", () => navigateToolFrameHistory(-1));

toolFrameForwardButtonEl.addEventListener("click", () => navigateToolFrameHistory(1));

toolFrameRefreshButtonEl.addEventListener("click", refreshToolFrame);

toolFrameAddressInputEl.addEventListener("keydown", (event) => {
  // The overlay swallows global keys, so the address bar handles its own.
  if (event.key === "Enter") {
    event.preventDefault();
    navigateAddressBar();
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    // Revert the edit and hand focus back to the page (can't go through
    // syncAddressBar — it no-ops while the input still holds focus).
    toolFrameAddressInputEl.value = addressBarDisplayUrl(activeToolFrameTab());
    toolFrameAddressInputEl.blur();
    activeToolFrame()?.focus();
  }
});

toolFrameCloseButtonEl.addEventListener("click", closeToolFrame);

// Escape closes the browser (the global key router ignores keys while the
// overlay is open, so the overlay owns this). The address bar's own Escape
// handler stops propagation, so it only blurs the input here.
toolFrameOverlayEl.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeToolFrame();
  }
});
