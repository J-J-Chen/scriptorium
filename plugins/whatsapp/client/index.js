// @ts-check
// plugins/whatsapp/client/index.js — the whatsapp plugin's client entry (phase
// 3 increment 3.6, the reference plugin; index.html held the chip's markup and
// app.js started it until then). activate(host) builds the chip, mounts it in
// the top bar's chip slot, binds chip.js to it, starts the 10s poll and
// refreshes it when the page returns. The loader runs it only while the server
// runs the plugin, so nothing polls /api/whatsapp otherwise.
import { mountWhatsappChip, refreshWhatsapp, startWhatsappPolling } from "./chip.js";

const GLYPH_PATH =
  "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413z";

// The chip as index.html had it (not widgets/chip.js's createChip: this one has
// the @ mentions pill and the "!" status label, and no latest-preview line).
// Count only (no chat names or message text); hidden at 0 unread and while
// WhatsApp is closed; a red "!" when the store can't be read (never silently
// hidden).
function chipRoot() {
  const template = document.createElement("template");
  template.innerHTML = `<div id="whatsappWidget" class="chip whatsapp-widget" hidden>
  <button
    id="whatsappToggle"
    class="chip-toggle whatsapp-toggle"
    type="button"
    aria-haspopup="true"
    aria-expanded="false"
    title="WhatsApp"
    aria-label="WhatsApp"
  >
    <svg class="chip-glyph whatsapp-glyph" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path fill="currentColor" d="${GLYPH_PATH}" />
    </svg>
    <span id="whatsappCount" class="chip-count">0</span>
    <span id="whatsappMentions" class="slack-direct whatsapp-mentions" hidden></span>
    <span id="whatsappStatus" class="whatsapp-status"></span>
  </button>
  <div
    id="whatsappDropdown"
    class="chip-dropdown whatsapp-dropdown"
    hidden
    role="menu"
    aria-label="WhatsApp unread chats"
  ></div>
</div>`;
  return template.content.firstElementChild;
}

export function activate(host) {
  const root = chipRoot();
  // The slot's first chip, where index.html had it (left of WeChat; the
  // requests chip, 9000, sorts after it).
  if (!host.topbar.addChip({ id: "whatsapp", order: 100, build: () => root })) return;
  mountWhatsappChip(root);
  startWhatsappPolling();
  host.refreshOnReturn(() => refreshWhatsapp({ fresh: true }), { id: "whatsapp" });
}
