// core/dom.js — cached references to the shell's structural elements.
// Queried once at module-eval (the DOM exists: the entry module is deferred).

export const workspaceTreeEl = document.querySelector("#tree");

export const keyboardSinkEl = document.querySelector("#keyboardSink");

export const tabsEl = document.querySelector("#tabs");

export const statusEl = document.querySelector("#status");

// The top bar's instance pill (core/instance-badge.js; app.js fills it at boot).
export const instanceBadgeEl = document.querySelector("#instanceBadge");

export const pickerButtonEl = document.querySelector("#pickerButton");

export const workspaceListToggleButtonEl = document.querySelector("#workspaceListToggleButton");

export const masterRegionEl = document.querySelector("#masterRegion");

// Placeholder shown in the master region when the active workspace has no
// windows (no terminals/files open yet).
export const emptyWorkspaceEl = document.querySelector("#emptyWorkspace");

export const filePickerEl = document.querySelector("#filePicker");

export const filePickerPathEl = document.querySelector("#filePickerPath");

export const filePickerFilterEl = document.querySelector("#filePickerFilter");

export const filePickerListEl = document.querySelector("#filePickerList");

export const filePickerChooseDirEl = document.querySelector("#filePickerChooseDir");

export const filePickerHintTextEl = document.querySelector("#filePickerHintText");

export const filePickerOpenPathRowEl = document.querySelector("#filePickerOpenPathRow");

export const filePickerOpenPathEl = document.querySelector("#filePickerOpenPath");

export const workspaceConfigButtonEl = document.querySelector("#workspaceConfigButton");

export const workspaceConfigEl = document.querySelector("#workspaceConfig");

export const workspaceConfigCloseEl = document.querySelector("#workspaceConfigClose");

export const workspaceConfigNameEl = document.querySelector("#workspaceConfigName");

export const workspaceConfigTicketsEl = document.querySelector("#workspaceConfigTickets");

export const workspaceConfigTicketAddEl = document.querySelector("#workspaceConfigTicketAdd");

export const workspaceConfigTicketInputEl = document.querySelector("#workspaceConfigTicketInput");

export const workspaceConfigPluginFieldsEl = document.querySelector("#workspaceConfigPluginFields");

export const workspaceConfigBaseDirEl = document.querySelector("#workspaceConfigBaseDir");

export const workspaceConfigBaseDirBrowseEl = document.querySelector("#workspaceConfigBaseDirBrowse");

export const workspaceConfigDirPathEl = document.querySelector("#workspaceConfigDirPath");

export const workspaceConfigDirTerminalEl = document.querySelector("#workspaceConfigDirTerminal");

export const workspaceConfigDirCopyEl = document.querySelector("#workspaceConfigDirCopy");

export const toastStackEl = document.querySelector("#toastStack");

export const toolFrameOverlayEl = document.querySelector("#toolFrameOverlay");

export const toolFrameHostEl = document.querySelector("#toolFrameHost");

export const toolFrameTabsEl = document.querySelector("#toolFrameTabs");

export const toolFrameNewTabButtonEl = document.querySelector("#toolFrameNewTabButton");

export const toolFrameBackButtonEl = document.querySelector("#toolFrameBackButton");

export const toolFrameForwardButtonEl = document.querySelector("#toolFrameForwardButton");

export const toolFrameRefreshButtonEl = document.querySelector("#toolFrameRefreshButton");

export const toolFrameAddressInputEl = document.querySelector("#toolFrameAddressInput");

export const toolFrameCloseButtonEl = document.querySelector("#toolFrameCloseButton");

export const windowLayoutEl = document.querySelector("#windowLayout");

export const layoutSplitterEl = document.querySelector("#layoutSplitter");

export const workspaceEl = document.querySelector(".workspace");

export const leftBarSplitterEl = document.querySelector("#leftBarSplitter");

export const addTerminalButtonEl = document.querySelector("#addTerminalButton");

export const terminalSpawnBarEl = document.querySelector("#terminalSpawnBar");

export const terminalWindowsEl = document.querySelector("#terminalWindows");

export const windowPopBackdropEl = document.querySelector("#windowPopBackdrop");

export const imageLightboxEl = document.querySelector("#imageLightbox");

export const lightboxImageEl = document.querySelector("#lightboxImage");

// The list pane is programmatically focusable (vim-style nav).
workspaceTreeEl.tabIndex = -1;
