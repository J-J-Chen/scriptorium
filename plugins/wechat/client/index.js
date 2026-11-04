// @ts-check
// plugins/wechat/client/index.js — the wechat plugin's client entry (phase 3
// increment 3.7, from the whatsapp template; index.html held the chip's markup
// and app.js started it until then). activate(host) builds the chip, mounts it
// in the top bar's chip slot, binds chip.js to it (chip.js queries no DOM at
// import), starts the 10s poll and refreshes it when the page returns. The
// loader runs it only while the server runs the plugin, so nothing polls
// /api/wechat otherwise.
import { mountWechatChip, refreshWechat, startWechatPolling } from "./chip.js";

// The chip as index.html had it: only the count on WeChat's Dock badge (its chat
// store is encrypted, so there are no names or text to show and no dropdown);
// hidden at 0 unread and while WeChat is closed; a red "!" when the badge can't
// be read. A click brings WeChat forward.
function chipRoot() {
  const template = document.createElement("template");
  template.innerHTML = `<div id="wechatWidget" class="chip wechat-widget" hidden>
  <button
    id="wechatToggle"
    class="chip-toggle wechat-toggle"
    type="button"
    title="WeChat"
    aria-label="WeChat"
  >
    <svg
      class="chip-glyph wechat-glyph"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      aria-hidden="true"
    >
      <defs>
        <!-- Cuts a gap around the front bubble and the back bubble's eyes. -->
        <mask id="wechatGlyphCut" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <rect width="24" height="24" fill="#fff" />
          <ellipse cx="16.2" cy="15.3" rx="7.9" ry="6.9" fill="#000" />
          <circle cx="6.4" cy="7.4" r="1.1" fill="#000" />
          <circle cx="12" cy="7.4" r="1.1" fill="#000" />
        </mask>
      </defs>
      <g fill="currentColor" mask="url(#wechatGlyphCut)">
        <ellipse cx="9.2" cy="9.6" rx="8.2" ry="6.9" />
        <path d="M3.6 13.6 2.9 18.4l4.5-2.8z" />
      </g>
      <path
        fill="currentColor"
        fill-rule="evenodd"
        d="M9.6 15.3a6.6 5.6 0 1 0 13.2 0a6.6 5.6 0 1 0-13.2 0zM13 14a.9.9 0 1 0 1.8 0a.9.9 0 1 0-1.8 0zm4.6 0a.9.9 0 1 0 1.8 0a.9.9 0 1 0-1.8 0z"
      />
      <path fill="currentColor" d="m20.2 19.2 1.4 3.4-4-2z" />
    </svg>
    <span id="wechatCount" class="chip-count">0</span>
    <span id="wechatStatus" class="wechat-status"></span>
  </button>
</div>`;
  return template.content.firstElementChild;
}

export function activate(host) {
  const root = chipRoot();
  // Where index.html had it: after the slot's WhatsApp (100) and requests
  // (9000) chips, before Calendar.
  if (!host.topbar.addChip({ id: "wechat", order: 9100, build: () => root })) return;
  mountWechatChip(root);
  startWechatPolling();
  host.refreshOnReturn(() => refreshWechat({ fresh: true }), { id: "wechat" });
}
