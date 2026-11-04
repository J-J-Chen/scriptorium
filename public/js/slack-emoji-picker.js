import {
  buildSlackEmojiPickerEntries,
  FALLBACK_SLACK_EMOJI_ENTRIES,
  filterSlackEmojiPickerEntries,
  loadSlackEmojiCatalog,
  SLACK_EMOJI_PICKER_CATEGORIES,
} from "./slack-emoji-picker-model.js";

const DEFAULT_PICKER_ID = "slack-message-reaction-picker";
const EXACT_REACTION_NAME_RE = /^[a-z0-9_+-]+(?:::[a-z0-9-]+)?$/i;

function exactReactionName(value) {
  const name = String(value).trim().replace(/^:+|:+$/g, "").toLowerCase();
  return name && name.length <= 128 && EXACT_REACTION_NAME_RE.test(name) ? name : null;
}

// One portal per instance. A surface other than Slack Messages (Linear's
// reactions) passes its own `id` so two open-able pickers never share DOM ids,
// and `allowExactName: false` when its emoji list is complete (no "Use :x:").
export function createSlackEmojiPicker({
  id: PICKER_ID = DEFAULT_PICKER_ID,
  allowExactName = true,
} = {}) {
  const PICKER_GRID_ID = `${PICKER_ID}-grid`;
  let picker = null;
  let searchInput = null;
  let categoryList = null;
  let resultGrid = null;
  let status = null;
  let target = null;
  let directory = null;
  let onSelect = null;
  let returnFocus = null;
  let resolveTarget = null;
  let selectedNames = new Set();
  let standardEntries = null;
  let entries = [];
  let category = "frequent";
  let catalogLoading = false;
  let catalogError = null;
  let positionFrame = null;
  let openGeneration = 0;

  function isOpen() {
    return Boolean(target && picker && !picker.hidden);
  }

  function queuePosition() {
    if (!isOpen()) return;
    if (positionFrame != null) cancelAnimationFrame(positionFrame);
    positionFrame = requestAnimationFrame(position);
  }

  function pickerTabStops() {
    return [...picker.querySelectorAll("button:not(:disabled), input:not(:disabled)")]
      .filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
  }

  function close({ restoreFocus = false } = {}) {
    openGeneration += 1;
    if (positionFrame != null) {
      cancelAnimationFrame(positionFrame);
      positionFrame = null;
    }
    const previousTarget = target;
    const previousReturnFocus = returnFocus;
    target = null;
    directory = null;
    onSelect = null;
    returnFocus = null;
    resolveTarget = null;
    selectedNames = new Set();
    if (picker) picker.hidden = true;
    if (previousTarget) {
      previousTarget.setAttribute("aria-expanded", "false");
      const focusTarget = previousReturnFocus?.isConnected
        ? previousReturnFocus
        : previousTarget;
      if (restoreFocus && focusTarget?.isConnected) {
        focusTarget.focus({ preventScroll: true });
      }
    }
  }

  // Message timelines repaint their rows wholesale. Let the owner replace an
  // anchor without rebuilding this portal and losing its search/focus state.
  function reanchor() {
    if (!isOpen()) return false;
    let replacement;
    if (typeof resolveTarget === "function") replacement = resolveTarget();
    else if (!target.isConnected) replacement = null;
    else return true;
    if (replacement === undefined) return true;
    if (!replacement?.isConnected) {
      close();
      return false;
    }
    if (replacement !== target) {
      target.setAttribute("aria-expanded", "false");
      target = replacement;
    }
    target.setAttribute("aria-controls", PICKER_ID);
    target.setAttribute("aria-expanded", "true");
    queuePosition();
    return true;
  }

  function targetVisibleRect() {
    if (!target?.isConnected) return null;
    const targetRect = target.getBoundingClientRect();
    let visibleLeft = Math.max(0, targetRect.left);
    let visibleTop = Math.max(0, targetRect.top);
    let visibleRight = Math.min(window.innerWidth, targetRect.right);
    let visibleBottom = Math.min(window.innerHeight, targetRect.bottom);
    for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      const clipsX = style.overflowX !== "visible";
      const clipsY = style.overflowY !== "visible";
      if (!clipsX && !clipsY) continue;
      const rect = ancestor.getBoundingClientRect();
      if (clipsX) {
        visibleLeft = Math.max(visibleLeft, rect.left);
        visibleRight = Math.min(visibleRight, rect.right);
      }
      if (clipsY) {
        visibleTop = Math.max(visibleTop, rect.top);
        visibleBottom = Math.min(visibleBottom, rect.bottom);
      }
    }
    if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return null;
    return targetRect;
  }

  function position() {
    positionFrame = null;
    if (!isOpen()) return;
    const targetRect = targetVisibleRect();
    if (!targetRect) {
      // A logical owner can briefly remove its anchor while replaying paged
      // results. Its next repaint will reanchor; keep the picker state intact.
      if (!target?.isConnected && typeof resolveTarget === "function") return;
      close();
      return;
    }
    const pickerRect = picker.getBoundingClientRect();
    const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const margin = 8 * zoom;
    const gap = 7 * zoom;
    let left = targetRect.left;
    left = Math.max(margin, Math.min(left, window.innerWidth - pickerRect.width - margin));
    let top = targetRect.bottom + gap;
    let above = false;
    if (top + pickerRect.height > window.innerHeight - margin) {
      above = true;
      top = targetRect.top - pickerRect.height - gap;
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - pickerRect.height - margin));
    picker.classList.toggle("is-above", above);
    picker.style.left = `${left / zoom}px`;
    picker.style.top = `${top / zoom}px`;
  }

  function visibleCategories() {
    const available = new Set(entries.map((entry) => entry.category));
    return SLACK_EMOJI_PICKER_CATEGORIES.filter(
      (item) => item.id !== "custom" || available.has("custom"),
    );
  }

  function renderCategories() {
    const categories = visibleCategories();
    if (!categories.some((item) => item.id === category)) category = "frequent";
    const fragment = document.createDocumentFragment();
    for (const item of categories) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "slack-message-reaction-picker-category";
      tab.dataset.category = item.id;
      tab.textContent = item.glyph;
      tab.title = item.label;
      tab.setAttribute("aria-label", item.label);
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", PICKER_GRID_ID);
      tab.setAttribute("aria-selected", String(item.id === category));
      tab.tabIndex = item.id === category ? 0 : -1;
      tab.addEventListener("click", () => {
        category = item.id;
        searchInput.value = "";
        render({ resetResultsScroll: true });
        resultGrid.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
      });
      tab.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const current = categories.findIndex((candidate) => candidate.id === item.id);
        const delta = event.key === "ArrowRight" ? 1 : -1;
        category = categories[(current + delta + categories.length) % categories.length].id;
        searchInput.value = "";
        render({ resetResultsScroll: true });
        categoryList
          .querySelector(`[data-category="${category}"]`)
          ?.focus({ preventScroll: true });
      });
      fragment.append(tab);
    }
    categoryList.replaceChildren(fragment);
  }

  function moveGridFocus(current, key) {
    const buttons = [...resultGrid.querySelectorAll("button:not(:disabled)")];
    const index = buttons.indexOf(current);
    if (index < 0 || !buttons.length) return;
    let nextButton = null;
    if (key === "Home") nextButton = buttons[0];
    else if (key === "End") nextButton = buttons.at(-1);
    else {
      const currentRect = current.getBoundingClientRect();
      const currentX = currentRect.left + currentRect.width / 2;
      const currentY = currentRect.top + currentRect.height / 2;
      let candidates = buttons
        .filter((button) => button !== current)
        .map((button) => {
          const rect = button.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const primary = key === "ArrowLeft" || key === "ArrowRight"
            ? x - currentX
            : y - currentY;
          const secondary = key === "ArrowLeft" || key === "ArrowRight"
            ? Math.abs(y - currentY)
            : Math.abs(x - currentX);
          return { button, primary, secondary };
        })
        .filter(({ primary }) =>
          key === "ArrowLeft" || key === "ArrowUp" ? primary < -1 : primary > 1);
      if (key === "ArrowLeft" || key === "ArrowRight") {
        candidates = candidates.filter(({ secondary }) =>
          secondary < currentRect.height / 2);
      }
      candidates.sort((a, b) =>
        Math.abs(a.primary) - Math.abs(b.primary) ||
        a.secondary - b.secondary);
      nextButton = candidates[0]?.button || null;
    }
    if (!nextButton) return;
    for (const button of buttons) button.tabIndex = button === nextButton ? 0 : -1;
    nextButton.focus({
      preventScroll: true,
    });
    nextButton.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function wireGridNavigation(button) {
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]
        .includes(event.key)) {
        return;
      }
      event.preventDefault();
      moveGridFocus(button, event.key);
    });
  }

  function entryMatchesReactionName(entry, name) {
    return entry.name === name ||
      (Array.isArray(entry.aliases) && entry.aliases.includes(name));
  }

  function entryAlreadySelected(entry) {
    return [...selectedNames].some((name) => entryMatchesReactionName(entry, name));
  }

  function renderResults({ resetScroll = false } = {}) {
    const query = searchInput.value;
    const results = filterSlackEmojiPickerEntries(entries, { category, query });
    const fragment = document.createDocumentFragment();
    const selectName = (name, entry = null) => {
      const select = onSelect;
      close();
      select?.(name, entry);
    };
    const exactName = exactReactionName(query);
    const exactEntry = exactName
      ? entries.find((entry) => entryMatchesReactionName(entry, exactName))
      : null;
    const offerExact =
      allowExactName &&
      exactName &&
      !selectedNames.has(exactName) &&
      !exactEntry;
    if (offerExact) {
      const exact = document.createElement("button");
      exact.type = "button";
      exact.className = "slack-message-reaction-picker-exact";
      exact.dataset.emojiName = exactName;
      exact.textContent = `Use :${exactName}:`;
      exact.title = `Add :${exactName}: even though it is not in the loaded directory`;
      exact.tabIndex = -1;
      exact.addEventListener("click", () => selectName(exactName));
      wireGridNavigation(exact);
      fragment.append(exact);
    }
    for (const entry of results) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "slack-message-reaction-picker-option";
      option.dataset.emojiName = entry.name;
      option.setAttribute("aria-label", `:${entry.name}:`);
      option.title = `:${entry.name}:`;
      option.tabIndex = -1;
      const alreadySelected = entryAlreadySelected(entry);
      option.classList.toggle("is-selected", alreadySelected);
      option.disabled = alreadySelected;
      if (alreadySelected) {
        option.title = `:${entry.name}: (already added)`;
        option.setAttribute("aria-label", `:${entry.name}: already added`);
      }
      if (entry.imageUrl) {
        const image = document.createElement("img");
        image.src = entry.imageUrl;
        image.alt = "";
        image.loading = "lazy";
        image.decoding = "async";
        option.append(image);
      } else {
        option.textContent = entry.glyph;
      }
      option.addEventListener("click", () => selectName(entry.name, entry));
      wireGridNavigation(option);
      fragment.append(option);
    }
    resultGrid.replaceChildren(fragment);
    if (resetScroll) resultGrid.scrollTop = 0;
    const firstEnabled = resultGrid.querySelector("button:not(:disabled)");
    if (firstEnabled) firstEnabled.tabIndex = 0;
    resultGrid.classList.toggle("is-empty", results.length === 0 && !offerExact);
    const categoryLabel =
      SLACK_EMOJI_PICKER_CATEGORIES.find((item) => item.id === category)?.label || "Emoji";
    const suffix = catalogLoading
      ? " · loading full catalog…"
      : catalogError
        ? " · common set shown; full catalog unavailable"
        : "";
    status.textContent = results.length
      ? `${results.length} ${query.trim() ? "matches" : categoryLabel.toLowerCase()}` +
        `${offerExact ? " · exact shortcode available" : ""}${suffix}`
      : offerExact
        ? `Exact shortcode fallback${suffix}`
        : `No emoji found${suffix}`;
  }

  function render({ resetResultsScroll = false } = {}) {
    if (!picker) return;
    const focusedEmoji = picker.contains(document.activeElement)
      ? document.activeElement?.dataset?.emojiName
      : null;
    const focusedCategory = picker.contains(document.activeElement)
      ? document.activeElement?.dataset?.category
      : null;
    renderCategories();
    renderResults({ resetScroll: resetResultsScroll });
    if (focusedEmoji) {
      const canonicalName =
        entries.find((entry) => entryMatchesReactionName(entry, focusedEmoji))?.name ||
        focusedEmoji;
      const restored = resultGrid.querySelector(
        `[data-emoji-name="${CSS.escape(canonicalName)}"]:not(:disabled)`,
      );
      if (restored) {
        for (const button of resultGrid.querySelectorAll("button:not(:disabled)")) {
          button.tabIndex = button === restored ? 0 : -1;
        }
        restored.focus({ preventScroll: true });
      } else {
        searchInput.focus({ preventScroll: true });
      }
    } else if (focusedCategory) {
      categoryList
        .querySelector(`[data-category="${CSS.escape(focusedCategory)}"]`)
        ?.focus({ preventScroll: true });
    }
    queuePosition();
  }

  function ensurePicker() {
    if (picker) return;
    picker = document.createElement("section");
    picker.id = PICKER_ID;
    picker.className = "slack-message-reaction-picker";
    picker.hidden = true;
    picker.setAttribute("role", "dialog");
    picker.setAttribute("aria-label", "Choose a reaction");

    const header = document.createElement("div");
    header.className = "slack-message-reaction-picker-header";
    searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.placeholder = "Search emoji";
    searchInput.autocomplete = "off";
    searchInput.spellcheck = false;
    searchInput.setAttribute("aria-label", "Search emoji");
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "slack-message-reaction-picker-close";
    closeButton.textContent = "×";
    closeButton.title = "Close emoji picker";
    closeButton.setAttribute("aria-label", "Close emoji picker");
    closeButton.addEventListener("click", () => close({ restoreFocus: true }));
    header.append(searchInput, closeButton);

    categoryList = document.createElement("div");
    categoryList.className = "slack-message-reaction-picker-categories";
    categoryList.setAttribute("role", "tablist");
    categoryList.setAttribute("aria-label", "Emoji categories");

    resultGrid = document.createElement("div");
    resultGrid.id = PICKER_GRID_ID;
    resultGrid.className = "slack-message-reaction-picker-grid";
    resultGrid.setAttribute("aria-label", "Emoji");

    status = document.createElement("div");
    status.className = "slack-message-reaction-picker-status";
    status.setAttribute("aria-live", "polite");

    picker.append(header, categoryList, resultGrid, status);
    document.body.append(picker);

    searchInput.addEventListener("input", () => renderResults({ resetScroll: true }));
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "Enter") {
        const first = resultGrid.querySelector("button:not(:disabled)");
        if (!first) return;
        event.preventDefault();
        if (event.key === "Enter") first.click();
        else first.focus({ preventScroll: true });
      }
    });
    picker.addEventListener("keydown", (event) => {
      if (event.key === "Tab") {
        const stops = pickerTabStops();
        const current = stops.indexOf(document.activeElement);
        if (!stops.length) return;
        const crossesStart = event.shiftKey && current <= 0;
        const crossesEnd = !event.shiftKey && current === stops.length - 1;
        if (!crossesStart && !crossesEnd) return;
        event.preventDefault();
        stops[event.shiftKey ? stops.length - 1 : 0].focus({ preventScroll: true });
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close({ restoreFocus: true });
      }
    });
    picker.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button, input")) return;
      const previousFocus = picker.contains(document.activeElement)
        ? document.activeElement
        : searchInput;
      // Chromium focuses <body> after a non-focusable interior pointerdown.
      // Restore the last dialog control after that default action without
      // preventing scrollbar dragging or other pointer behavior.
      window.setTimeout(() => {
        if (!isOpen() || picker.contains(document.activeElement)) return;
        const focusTarget = previousFocus?.isConnected ? previousFocus : searchInput;
        focusTarget.focus({ preventScroll: true });
      }, 0);
    });
    // Focusout is deliberately not a dismissal signal: clicking grid gaps,
    // padding, the status row, or a scrollbar focuses <body> in Chromium. The
    // trapped Tab loop, Escape, and this outside-pointer handler own dismissal.
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!isOpen() || picker.contains(event.target) || target?.contains(event.target)) return;
        close();
      },
      { capture: true },
    );
    document.addEventListener("scroll", queuePosition, { capture: true, passive: true });
    window.addEventListener("resize", queuePosition, { passive: true });
    const zoomObserver = new MutationObserver(queuePosition);
    zoomObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });
  }

  async function open(options = {}) {
    if (!options.target?.isConnected || typeof options.onSelect !== "function") return false;
    ensurePicker();
    close();
    const generation = openGeneration;
    target = options.target;
    directory = options.directory || null;
    onSelect = options.onSelect;
    returnFocus = options.returnFocus || null;
    resolveTarget = typeof options.reanchor === "function" ? options.reanchor : null;
    selectedNames = new Set(options.selectedNames || []);
    category = "frequent";
    searchInput.value = "";
    catalogError = null;
    entries = buildSlackEmojiPickerEntries(
      directory,
      standardEntries || FALLBACK_SLACK_EMOJI_ENTRIES,
    );
    picker.hidden = false;
    picker.setAttribute("aria-label", options.ariaLabel || "Choose a reaction");
    target.setAttribute("aria-controls", PICKER_ID);
    target.setAttribute("aria-expanded", "true");
    render({ resetResultsScroll: true });
    searchInput.focus({ preventScroll: true });

    if (standardEntries) return true;
    catalogLoading = true;
    renderResults();
    try {
      const loaded = await loadSlackEmojiCatalog();
      if (!isOpen() || generation !== openGeneration) return true;
      standardEntries = loaded;
      entries = buildSlackEmojiPickerEntries(directory, standardEntries);
      catalogError = null;
    } catch (error) {
      if (!isOpen() || generation !== openGeneration) return true;
      catalogError = error;
    } finally {
      if (isOpen() && generation === openGeneration) {
        catalogLoading = false;
        render();
      }
    }
    return true;
  }

  return Object.freeze({
    close,
    closeIfTargetWithin(element) {
      if (target && element?.contains(target)) close();
    },
    contains(element) {
      return Boolean(picker?.contains(element));
    },
    isOpen,
    open,
    reanchor,
  });
}
