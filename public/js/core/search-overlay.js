// @ts-check
// core/search-overlay.js — import-free leaf. The shared
// skeleton for the Requests / Plan / Inbox search overlays: the selected index,
// the wrap-or-clamp arrow navigation, the Escape/Enter dispatch, and the
// input/keydown/backdrop wiring. Each surface still owns its search(query) →
// items, its render(results, selectedIndex) DOM (wiring row clicks to the helper's
// setSelected + choose), and its onChoose(item).
//
// createSearchOverlay(opts) → { show, close, run, isOpen, setSelected, choose,
//   getSelectedIndex, getResults }.
//   wrap:false = clamp (Requests/Plan); wrap:true = modulo wrap (Inbox).
//   keyOf: map an event to a key name (Requests/Plan pass normalizedKey; Inbox the
//     default event.key). stopKeys:true calls stopPropagation on handled keys so a
//     bare Enter/Escape can't reach the window leader (Requests/Plan); Inbox keeps
//     its historical preventDefault-only.
export function createSearchOverlay({
  overlayEl,
  inputEl,
  search,
  render,
  onChoose,
  wrap = false,
  keyOf = (event) => event.key,
  stopKeys = true,
  onShow,
  onClose,
  showQuery,
  focusSelect = false,
}) {
  let results = [];
  let selectedIndex = 0;

  const rerender = () => render(results, selectedIndex);

  function run() {
    results = search(inputEl?.value || "") || [];
    selectedIndex = Math.min(selectedIndex, Math.max(0, results.length - 1));
    rerender();
  }

  function move(delta) {
    const count = results.length;
    if (!count) return;
    selectedIndex = wrap
      ? (selectedIndex + delta + count) % count
      : Math.max(0, Math.min(count - 1, selectedIndex + delta));
    rerender();
  }

  function isOpen() {
    return overlayEl ? !overlayEl.hidden : false;
  }

  function show() {
    if (!overlayEl) return;
    selectedIndex = 0;
    if (inputEl) inputEl.value = showQuery ? showQuery() : "";
    overlayEl.hidden = false;
    onShow?.();
    run();
    inputEl?.focus();
    if (focusSelect) inputEl?.select();
  }

  function close({ restoreFocus = true } = {}) {
    if (!overlayEl || overlayEl.hidden) return;
    overlayEl.hidden = true;
    results = [];
    selectedIndex = 0;
    onClose?.({ restoreFocus });
  }

  function setSelected(index) {
    selectedIndex = index;
  }

  function choose() {
    onChoose(results[selectedIndex]);
  }

  function handleKeydown(event) {
    const key = keyOf(event);
    const consume = () => {
      event.preventDefault();
      if (stopKeys) event.stopPropagation();
    };
    if (key === "Escape") {
      consume();
      close();
      return;
    }
    if (key === "ArrowDown") {
      consume();
      move(1);
      return;
    }
    if (key === "ArrowUp") {
      consume();
      move(-1);
      return;
    }
    if (key === "Enter") {
      consume();
      choose();
    }
  }

  inputEl?.addEventListener("input", run);
  overlayEl?.addEventListener("keydown", handleKeydown);
  overlayEl?.addEventListener("click", (event) => {
    if (event.target === overlayEl) close();
  });

  return {
    show,
    close,
    run,
    isOpen,
    setSelected,
    choose,
    getSelectedIndex: () => selectedIndex,
    getResults: () => results,
  };
}
