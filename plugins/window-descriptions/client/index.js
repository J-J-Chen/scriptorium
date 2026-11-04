// @ts-check
// The window-descriptions plugin's client: it provides the terminal.describe
// service, the describe button, the hover card and the `title | headline`
// suffix (window-description.js), which terminals.js takes from the FE host.
// While the plugin is off this module never loads: terminals render with no
// describe button, no hover card and no headline.
import {
  createDescribeButton, forgetWindowDescription, pruneWindowDescriptionState, refreshWindowDescription,
  wireWindowDescription,
} from "./window-description.js";

export function activate(host) {
  // terminals.js: createDescribeButton() when it builds a window's header
  // (or for every window built before this plugin activated), wire(view) once
  // the view exists, refresh(view) on each summary (it renders the headline),
  // forget(id) on dispose and prune(liveIds) on each inventory.
  host.services.provide("terminal.describe", Object.freeze({
    createDescribeButton,
    wire: wireWindowDescription,
    refresh: refreshWindowDescription,
    forget: forgetWindowDescription,
    prune: pruneWindowDescriptionState,
  }));
}
