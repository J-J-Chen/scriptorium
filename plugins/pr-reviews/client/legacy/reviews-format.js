// @ts-check
// reviews-format.js — the small, pure presentation helpers shared by the Reviews
// chip/queue (widgets/pr-reviews.js) and the Reviews page (reviews-page.js):
// the tag chip, relative/clock times, the short SHA / PR-number forms, the
// repository label and other reviewers' approvals.
// DOM-only (document.createElement) and import-free, so a probe can load it alone.

const SVG_NS = "http://www.w3.org/2000/svg";

// The server owns every tag's kind, label and tone (scripts/fixtures/
// pr-reviews-contract.mjs). The FE only maps a tone to a class and draws two
// glyphs inside the label: ⟳ becomes the spinner, ✓ the green check.
const TAG_TONES = new Set(["sapphire", "green", "yellow", "red", "muted", "quiet", "mauve"]);

function spinnerGlyph() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "reviews-spin");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M12.7 4.1A6 6 0 1 0 14 8M10 4h3V1");
  svg.append(path);
  return svg;
}

// renderTag(tag, {compact}) → <span class="reviews-tag tone-…">. `compact` draws
// a running tag as the spinner plus its elapsed detail ("⟳9m"), the queue's
// space-saving form; every other tag keeps its full label.
export function renderTag(tag, { compact = false } = {}) {
  const el = document.createElement("span");
  const tone = TAG_TONES.has(tag?.tone) ? tag.tone : "muted";
  el.className = `reviews-tag tone-${tone}`;
  if (tag?.kind) el.dataset.kind = tag.kind;
  const label = String(tag?.label || "").trim();
  el.title = label;
  const text = compact && tag?.kind === "reviewing" && tag.detail ? `⟳${tag.detail}` : label;
  // Split on the two glyph markers, keeping each as its own token.
  // Glyphs and words are separate inline-flex items; the tag's gap spaces them.
  for (const raw of text.split(/([⟳✓])/u)) {
    const part = raw.trim();
    if (!part) continue;
    if (part === "⟳") {
      el.append(spinnerGlyph());
      el.classList.add("has-spinner");
    } else if (part === "✓") {
      const check = document.createElement("span");
      check.className = "reviews-tag-check";
      check.textContent = "✓";
      el.append(check);
    } else {
      el.append(document.createTextNode(part));
    }
  }
  return el;
}

// "12s ago" / "3m ago" / "2h ago" / "4d ago"; "" for a missing or bad time.
export function formatAgo(iso, nowMs = Date.now()) {
  const at = Date.parse(iso || "");
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - at) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function sha7(value) {
  return String(value || "").slice(0, 7);
}

// The session title: the PR number's last three digits ("12794" → "794").
export function prShort(number) {
  const digits = String(number ?? "").replace(/\D/gu, "");
  return digits.slice(-3);
}

// The PR's owner/name when a bare "#41" would be ambiguous: no repository is
// mapped (there is no built-in mapping), more than one is, or the PR is not
// from the first mapping. "" otherwise.
export function repoLabel(card, snapshot) {
  const mapped = Array.isArray(snapshot?.settings?.repositories) ? snapshot.settings.repositories : [];
  const repository = String(card?.repository || "");
  if (!repository) return "";
  return mapped.length !== 1 || mapped[0].repository !== repository ? repository : "";
}

// Other reviewers' approvals (card.approval: {by, stale}, newest approver
// first) in the space a card line has: "ana" or "ana +2"; a bot's "[bot]"
// suffix is left off, as GitHub shows it. "" when nobody else approved.
export function approvalWho(approval) {
  const by = Array.isArray(approval?.by) ? approval.by.filter(Boolean) : [];
  if (!by.length) return "";
  const first = by[0].replace(/\[bot\]$/u, "");
  return by.length > 1 ? `${first} +${by.length - 1}` : first;
}

// The same approvals in full, for a tooltip.
export function approvalTitle(approval) {
  const by = Array.isArray(approval?.by) ? approval.by.filter(Boolean) : [];
  if (!by.length) return "";
  return `Approved by ${by.join(", ")}${approval.stale ? " (on an older commit)" : ""}`;
}

// Local 24-hour clock, "19:54".
export function formatClock(iso) {
  const date = new Date(iso || "");
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

// A failed poll other than a signed-out gh, as the chip (`short`) and the
// banners (`text`) word it. A rate limit says when GitHub resets and offers no
// Retry until then (the server would not poll before it; an unknown reset is
// a secondary limit the server waits out on its own timer).
export function githubTrouble(error, nowMs = Date.now()) {
  if (error?.code !== "github_rate_limited") return { short: "GitHub didn't answer", text: "GitHub didn't answer", retry: true };
  const resetMs = Date.parse(error.resetAt || "");
  if (!Number.isFinite(resetMs)) return { short: "GitHub rate limit", text: "GitHub rate limit reached", retry: false };
  if (resetMs <= nowMs) return { short: "GitHub rate limit", text: "GitHub rate limit reached", retry: true };
  return { short: "GitHub rate limit", text: `GitHub rate limit · resets ${formatClock(error.resetAt)}`, retry: false };
}
