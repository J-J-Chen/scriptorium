// Text contrast in every theme (phase 4 increment 4.36). The palette tokens
// are parsed from the shell's stylesheet itself (public/css/*.css in link
// order, scripts/css-parts.mjs; the dark `:root` block and each
// `:root[data-theme=…]` override), so a palette edit that drops text below
// WCAG AA's 4.5:1, or a theme block that forgets a token, fails here:
// - --text-muted (the app's muted text: hints, counts, times, key legends)
//   and the text greys above it reach 4.5:1 on --base and --surface-0, in the
//   dark ramp's order, so muted never outranks a label;
// - each accent reads as text on --base, --mantle, --crust and --surface-0 (and
//   those as text on it: the ratio is symmetric), and a light accent on its
//   own tints too;
// - a rule's text in any stylesheet (public/css/*.css, plugins/*/styles.css),
//   on its own background or the one its base rule sets, reads at AA in each
//   theme where it does in the dark one: token, color-mix(), rgb()/rgba() and
//   hsl()/hsla() colours, a see-through tint or scrim over each surface it may
//   sit on, and a theme's own `:root[data-theme=…] <selector>` (or
//   `html[data-theme=…] <selector>`) override;
// - the NESTED rows, text on a tint its container paints, read at AA in each
//   theme 4.36 added;
// - --overlay-0 (3.4:1 on --base) colours only what is not read as text:
//   KEPT lists those rules, so a new text rule on it fails.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { coreStylesheets, readCoreCss } from "../../scripts/css-parts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const AA = 4.5;

// The custom properties a block declares, `--name` -> raw value.
function blockTokens(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(stripComments(css));
  if (!match) return null;
  return Object.fromEntries([...match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

// A token's colour as [r, g, b], following var(--x) through `tokens`.
function resolveHex(tokens, name, seen = new Set()) {
  assert.ok(!seen.has(name), `${name}: a var() cycle`);
  seen.add(name);
  const value = tokens[name];
  assert.ok(value, `${name} is not declared`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref) return resolveHex(tokens, ref[1], seen);
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  assert.ok(hex, `${name}: ${value} is not a #hex colour this test can read`);
  return hexRgb(hex[1]);
}

function hexRgb(digits) {
  const six = digits.length === 3 ? [...digits].map((d) => d + d).join("") : digits;
  return [0, 2, 4].map((i) => parseInt(six.slice(i, i + 2), 16));
}

// `a, b(c, d)` -> ["a", "b(c, d)"]: commas outside brackets only.
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ("([".includes(text[i])) depth += 1;
    else if (")]".includes(text[i])) depth -= 1;
    else if (text[i] === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

// rgb()/rgba() or hsl()/hsla() arguments, comma or space separated with an
// optional `/ alpha` (a number or a percentage), as {rgb, alpha}.
function readFunctional(name, args) {
  const parts = args.replace("/", " ").split(/[\s,]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const alpha = parts[3] === undefined ? 1 : parseFloat(parts[3]) / (parts[3].endsWith("%") ? 100 : 1);
  let rgb = parts.slice(0, 3).map((part) => (part.endsWith("%") ? parseFloat(part) * 2.55 : parseFloat(part)));
  if (name.startsWith("hsl")) {
    const [hue, s, l] = [parseFloat(parts[0]), parseFloat(parts[1]) / 100, parseFloat(parts[2]) / 100];
    const reach = s * Math.min(l, 1 - l);
    const at = (n) => (((n + hue / 30) % 12) + 12) % 12;
    rgb = [0, 8, 4].map((n) => 255 * (l - reach * Math.max(-1, Math.min(at(n) - 3, 9 - at(n), 1))));
  }
  return [...rgb, alpha].some(Number.isNaN) ? null : { rgb, alpha };
}

// A colour value as {rgb, alpha}, or null when this test cannot read it (a
// gradient, none, a var() nothing declares). It follows var() and its
// fallback, and reads #hex, black, white, transparent, currentcolor
// (`current`, the text colour), rgb()/rgba(), hsl()/hsla() and
// color-mix(in srgb, A [p%], B [q%]) the way CSS does: premultiplied, so a
// mix with transparent is A at p% opacity.
const NAMED = { black: [0, 0, 0], white: [255, 255, 255] };
function readColour(tokens, raw, current = null, depth = 0) {
  const value = raw.trim().replace(/\s*!important$/, "");
  if (depth > 12) return null;
  if (NAMED[value]) return { rgb: NAMED[value], alpha: 1 };
  if (value === "transparent") return { rgb: [0, 0, 0], alpha: 0 };
  if (/^currentcolor$/i.test(value)) return current;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) return { rgb: hexRgb(hex[1]), alpha: 1 };
  const functional = /^(rgba?|hsla?)\((.*)\)$/i.exec(value);
  if (functional) return readFunctional(functional[1].toLowerCase(), functional[2]);
  const ref = /^var\((--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(value);
  if (ref) {
    const next = tokens[ref[1]] ?? ref[2];
    return next === undefined ? null : readColour(tokens, next, current, depth + 1);
  }
  const mix = /^color-mix\(\s*in srgb\s*,(.*)\)$/.exec(value);
  const parts = mix ? splitTopLevel(mix[1]) : [];
  if (parts.length !== 2) return null;
  const sides = parts.map((part) => {
    const weighted = /^(.*?)\s+(\d+(?:\.\d+)?)%$/.exec(part);
    return weighted ? { colour: readColour(tokens, weighted[1], current, depth + 1), weight: Number(weighted[2]) } : { colour: readColour(tokens, part, current, depth + 1), weight: null };
  });
  if (!sides[0].colour || !sides[1].colour) return null;
  const [p, q] = sides.map((side) => side.weight);
  const [wa, wb] = p === null && q === null ? [50, 50] : [p ?? 100 - q, q ?? 100 - p];
  const sum = wa + wb;
  const [a, b] = [sides[0].colour, sides[1].colour];
  const alpha = (a.alpha * wa + b.alpha * wb) / sum;
  if (alpha === 0) return { rgb: [0, 0, 0], alpha: 0 };
  const rgb = [0, 1, 2].map((i) => (a.rgb[i] * a.alpha * wa + b.rgb[i] * b.alpha * wb) / sum / alpha);
  return { rgb, alpha: alpha * Math.min(1, sum / 100) };
}

// The rgb a colour paints over an opaque one.
const composite = ({ rgb, alpha }, under) => rgb.map((v, i) => v * alpha + under[i] * (1 - alpha));

// WCAG 2.x relative luminance and contrast ratio.
function luminance([r, g, b]) {
  const channel = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const css = readCoreCss(ROOT);
const dark = blockTokens(css, ":root");
const themeSelectors = [...stripComments(css).matchAll(/(?:^|\n)(:root\[data-theme="[\w-]+"\])\s*\{/g)].map((m) => m[1]);
// Every theme: [label, tokens], the dark :root first, each override over it.
const THEMES = [[":root", dark], ...themeSelectors.map((selector) => [selector, { ...dark, ...blockTokens(css, selector) }])];
const ratio = (tokens, fg, bg) => contrast(resolveHex(tokens, fg), resolveHex(tokens, bg));

const TEXT_RAMP = ["--text", "--subtext-1", "--subtext-0", "--text-muted", "--overlay-2", "--overlay-1", "--overlay-0"];
const ACCENTS = ["--blue", "--green", "--teal", "--mauve", "--pink", "--peach", "--red", "--yellow",
  "--rosewater", "--flamingo", "--maroon", "--sky", "--sapphire", "--lavender"];

const sheets = () => {
  const out = coreStylesheets(ROOT);
  for (const dir of fs.readdirSync(path.join(ROOT, "plugins"))) {
    if (fs.existsSync(path.join(ROOT, "plugins", dir, "styles.css"))) out.push(`plugins/${dir}/styles.css`);
  }
  return out;
};
// Every rule of a stylesheet: {selectors (its list, whitespace collapsed), body}.
const rules = (text) => [...stripComments(text).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((m) => ({ head: m[1].trim().replace(/\s+/g, " "), body: m[2] }));
const tokenOf = (body, property) =>
  new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*var\\((--[\\w-]+)\\)\\s*(?:!important\\s*)?;`).exec(body)?.[1] ?? null;
// The last value a rule body gives each property, background-color read as
// `background`.
function declarations(body) {
  const values = {};
  for (const declaration of body.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon <= 0) continue;
    const property = declaration.slice(0, colon).trim();
    values[property === "background-color" ? "background" : property] = declaration.slice(colon + 1).trim().replace(/\s+/g, " ");
  }
  return values;
}

test("contrast helper: black on white is 21:1, a colour on itself 1:1", () => {
  assert.equal(contrast([0, 0, 0], [255, 255, 255]).toFixed(2), "21.00");
  assert.equal(contrast([30, 30, 46], [30, 30, 46]), 1);
});

test("the light theme exists and redeclares every colour :root defines", () => {
  assert.ok(dark, ":root block found");
  assert.ok(themeSelectors.includes(':root[data-theme="light"]'), "the light theme block");
  // A literal colour in :root is the dark theme's own; a theme that leaves one
  // out paints the dark value. --iframe-bg hosts external pages, light on purpose.
  const literal = Object.entries(dark).filter(([name, value]) => name !== "--iframe-bg" && !/^var\(/.test(value)).map(([name]) => name);
  for (const name of [...TEXT_RAMP, ...ACCENTS, "--base", "--mantle", "--crust", "--surface-0"]) assert.ok(literal.includes(name), `:root's ${name}`);
  for (const selector of themeSelectors) {
    const own = blockTokens(css, selector);
    assert.deepEqual(literal.filter((name) => !own[name]), [], `${selector} declares its own value for each`);
  }
});

test("every theme: the text greys reach 4.5:1 on --base and --surface-0, --text-muted included", () => {
  for (const [label, tokens] of THEMES) {
    for (const fg of ["--text", "--subtext-1", "--subtext-0", "--text-muted"]) {
      for (const bg of ["--base", "--surface-0"]) {
        const value = ratio(tokens, fg, bg);
        assert.ok(value >= AA, `${label} ${fg} on ${bg}: ${value.toFixed(2)}:1 < ${AA}:1`);
      }
    }
  }
  // Why the token exists: the old muted colour fails AA on both.
  assert.ok(ratio(dark, "--overlay-0", "--surface-0") < AA);
});

test("every theme: the greys keep the dark ramp's order, so muted text never outranks a label", () => {
  for (const [label, tokens] of THEMES) {
    const ratios = TEXT_RAMP.map((name) => ratio(tokens, name, "--base"));
    for (let i = 1; i < TEXT_RAMP.length; i += 1) {
      assert.ok(ratios[i] < ratios[i - 1], `${label}: ${TEXT_RAMP[i]} (${ratios[i].toFixed(2)}:1) is not dimmer than ${TEXT_RAMP[i - 1]} (${ratios[i - 1].toFixed(2)}:1)`);
    }
  }
});

test("every theme: --overlay-1 and -2, which colour many hints, reach 4.5:1 on --mantle (and on --base in a theme 4.36 added)", () => {
  for (const [label, tokens] of THEMES) {
    for (const fg of ["--overlay-2", "--overlay-1"]) {
      const backgrounds = label === ":root" ? ["--mantle"] : ["--mantle", "--base"];
      for (const bg of backgrounds) {
        const value = ratio(tokens, fg, bg);
        assert.ok(value >= AA, `${label} ${fg} on ${bg}: ${value.toFixed(2)}:1 < ${AA}:1`);
      }
    }
  }
  // The owner's dark --overlay-1 is 4.44:1 on --base, as before 4.36; it may
  // not drop further.
  assert.ok(ratio(dark, "--overlay-1", "--base") >= 4.4);
});

test("every theme: each accent reads at 4.5:1 on --base, --mantle, --crust and --surface-0", () => {
  for (const [label, tokens] of THEMES) {
    for (const accent of ACCENTS) {
      for (const bg of ["--base", "--mantle", "--crust", "--surface-0"]) {
        const value = ratio(tokens, accent, bg);
        assert.ok(value >= AA, `${label} ${accent} on ${bg}: ${value.toFixed(2)}:1 < ${AA}:1`);
      }
    }
  }
});

test("the light theme: each accent reads at 4.5:1 on its own tint, up to 18% over --surface-0 and 26% over --mantle and --base", () => {
  // The heaviest tints a rule sets accent text on where the dark theme reads
  // at AA. The light accents are dark enough for each, so the next rule on
  // such a tint needs no override; the rule check below covers the rest.
  const tokens = THEMES.find(([label]) => label === ':root[data-theme="light"]')[1];
  for (const accent of ACCENTS) {
    for (const [percent, surface] of [[18, "--surface-0"], [26, "--mantle"], [26, "--base"]]) {
      const tint = readColour(tokens, `color-mix(in srgb, var(${accent}) ${percent}%, var(${surface}))`);
      const value = contrast(resolveHex(tokens, accent), tint.rgb);
      assert.ok(value >= AA, `light ${accent} on its ${percent}% tint over ${surface}: ${value.toFixed(2)}:1 < ${AA}:1`);
    }
  }
});

// A transparent background (a color-mix() with transparent) shows the surface
// under it, which a stylesheet cannot name: each of these is checked.
const UNDER = ["--base", "--mantle", "--surface-0"];

// The rules a theme-scoped selector applies in: `:root[data-theme="light"] .x`
// (or `html[data-theme="light"] .x`, `[data-theme="light"] .x`: core/theme.js
// sets it on <html>) only in that theme, where it outranks `.x`.
const THEME_SCOPED = /^(?::root|html)?(\[data-theme="[\w-]+"\])\s+(.+)$/;
const themeLabel = (attribute) => (attribute === '[data-theme="dark"]' ? ":root" : `:root${attribute}`);

// selector -> {scope ("*" or a theme label) -> {property -> value}}: the
// values the cascade gives each selector of every stylesheet (the last wins).
function cascade() {
  const map = new Map();
  for (const rel of sheets()) {
    for (const { head, body } of rules(read(rel))) {
      if (/^:root(?:\[data-theme="[\w-]+"\])?$/.test(head)) continue; // the token blocks
      const values = declarations(body);
      if (!Object.keys(values).length) continue;
      for (const raw of splitTopLevel(head)) {
        const scoped = THEME_SCOPED.exec(raw);
        const [scope, selector] = scoped ? [themeLabel(scoped[1]), scoped[2]] : ["*", raw];
        const entry = map.get(selector) ?? { rel, scopes: {} };
        Object.assign((entry.scopes[scope] ??= {}), values);
        map.set(selector, entry);
      }
    }
  }
  return map;
}

// The selectors that match every element `selector` matches, nearest first:
// its last compound with a trailing class, attribute or pseudo-class dropped,
// one at a time (`.a.b:hover` -> `.a.b`, `.a`). A state rule that sets only
// a background (or only a colour) paints over the colour (or on the
// background) the nearest of them sets.
function relaxations(selector) {
  if (selector.includes("::")) return []; // a pseudo-element is its own box
  const out = [];
  let current = selector;
  for (;;) {
    const match = /^(.*?)(:not\([^()]*\)|:[\w-]+(?:\([^()]*\))?|\[[^\]]*\]|\.[\w-]+)$/.exec(current);
    if (!match || !match[1] || /[\s>+~]$/.test(match[1])) return out;
    current = match[1];
    out.push(current);
  }
}

// The colour or background `selector` paints with in a theme: its own, then
// the nearest relaxation's; a theme-scoped value wins in its theme.
function painted(map, selector, label, property) {
  for (const candidate of [selector, ...relaxations(selector)]) {
    const scopes = map.get(candidate)?.scopes;
    const value = scopes?.[label]?.[property] ?? scopes?.["*"]?.[property];
    if (value) return value;
  }
  return null;
}

// A selector's text contrast in a theme: [[under, ratio, what]], one per
// surface a see-through background may sit on (under null: it is opaque), or
// null when a value is one this test cannot read (a gradient, none).
function readings(map, selector, label, tokens) {
  const [colorValue, backgroundValue] = ["color", "background"].map((property) => painted(map, selector, label, property));
  if (!colorValue || !backgroundValue) return null;
  const fg = readColour(tokens, colorValue);
  const bg = fg && readColour(tokens, backgroundValue, fg);
  if (!bg || bg.alpha === 0) return null; // nothing painted: the surface is unknown
  const unders = bg.alpha === 1 ? [null] : UNDER;
  return unders.map((under) => {
    const back = under ? composite(bg, readColour(tokens, `var(${under})`).rgb) : bg.rgb;
    return [under, contrast(composite(fg, back), back), `${colorValue} on ${backgroundValue}${under ? ` over ${under}` : ""}`];
  });
}

// Rules whose light text once fell under AA on a tint or a black scrim
// (4.36), some through their base rule's background: each must be read, so a
// parser that drops them fails here instead of passing on nothing.
const MUST_READ = [".terminal-ticket-button", ".slack-message-send", ".wake-toggle.active",
  ".plan-card-action.is-link.is-copied", ".slack-message-file-badge", ".slack-messages-identity-state",
  ".slack-mentions-only-chip", ".chip-notif-latest", ".is-pinned .slack-messages-destination-glyph",
  ".is-wake .slack-messages-destination-glyph", ".reviews-tag.tone-green", ".status-badge[data-status=\"merged\"]",
  ".terminal-geom-chip", ".terminal-geom-chip:hover", ".reviews-term-chip", ".reviews-term-chip:hover"];

test("a rule's text reads at AA in every theme where it does in the dark one, on token, color-mix() or rgba() backgrounds", () => {
  const map = cascade();
  const problems = [];
  const checked = new Set();
  let mixes = 0;
  for (const selector of map.keys()) {
    const darkReadings = readings(map, selector, ":root", dark);
    if (!darkReadings) continue;
    const others = THEMES.slice(1).map(([label, tokens]) => [label, readings(map, selector, label, tokens)]);
    if (others.some(([, value]) => !value)) continue;
    checked.add(selector);
    if (darkReadings[0][2].includes("color-mix(")) mixes += 1;
    for (const [under, darkRatio] of darkReadings) {
      if (darkRatio < AA) continue; // already short in dark: not a theme's doing
      for (const [label, value] of others) {
        // The same surface, or every one when only one side is see-through.
        for (const [, ratioThere, what] of value.filter(([at]) => at === under || at === null || under === null)) {
          if (ratioThere < AA) problems.push(`${map.get(selector).rel} ${selector}: ${what} is ${ratioThere.toFixed(2)}:1 in ${label} (dark ${darkRatio.toFixed(2)})`);
        }
      }
    }
  }
  assert.deepEqual(MUST_READ.filter((selector) => !checked.has(selector)), [], "selectors this test must read");
  assert.ok(checked.size >= 450 && mixes >= 230, `expected ~510 readable selectors, ~270 with a color-mix(); saw ${checked.size}, ${mixes}`);
  assert.deepEqual(problems, []);
});

// The value the first of `selectors` that sets `property` gives it in a theme
// (the theme's own override first), relaxations aside.
function firstSet(map, selectors, label, property) {
  for (const selector of selectors) {
    const scopes = map.get(selector)?.scopes;
    const value = scopes?.[label]?.[property] ?? scopes?.["*"]?.[property];
    if (value) return value;
  }
  return null;
}

// The colours a background value may show over `under`: its layers bottom
// up, a linear-gradient() as each of its stops; null when one is unreadable.
function paintsOver(tokens, value, under) {
  let out = [under];
  for (const layer of splitTopLevel(value).reverse()) {
    const gradient = /^linear-gradient\((.*)\)$/.exec(layer);
    const stops = gradient
      ? splitTopLevel(gradient[1]).filter((stop) => !/^(?:to |-?[\d.]+deg$)/.test(stop)).map((stop) => stop.replace(/\s+-?[\d.]+%$/, ""))
      : [layer];
    const colours = stops.map((stop) => readColour(tokens, stop));
    if (colours.some((colour) => !colour)) return null;
    out = out.flatMap((rgb) => colours.map((colour) => composite(colour, rgb)));
  }
  return out;
}

// Text on a tint its container paints, which the check above (a selector and
// its relaxations) cannot see: the rows 4.36 gave a light-only rule. `text`:
// the selectors its colour and opacity come from, the first that sets each
// winning; `on`: the backgrounds under it, outermost first, each [selectors,
// property]. A see-through stack is read over each of UNDER, a gradient at
// each stop.
const TRAILING = ".slack-messages-destination-trailing";
const NAV_ALL = [[[".slack-messages-view"], "background"], [[".slack-messages-nav-box"], "background"]];
const PICKER_ROW = [[[".file-picker-panel"], "background"], [[".file-picker-row.selected"], "background"]];
const NESTED = [
  { text: [".file-picker-row.selected .file-picker-twisty", ".file-picker-twisty"], on: PICKER_ROW },
  { text: [".file-picker-row.selected.file-picker-updir .file-picker-name", ".file-picker-row.file-picker-updir .file-picker-name"], on: PICKER_ROW },
  ...["is-pinned", "is-wake", "is-pinned.is-wake"].map((state) => ({
    text: [`.slack-messages-nav-box.is-all .slack-messages-nav-row.${state.split(".")[0]} ${TRAILING}`, TRAILING],
    on: [...NAV_ALL, [[`.slack-messages-nav-box.is-all .slack-messages-nav-row.${state}`], "--slack-message-state-highlight"]],
  })),
  { text: [".gcal-event-title"], on: [[[".gcal-event:not(.is-maybe):hover", ".gcal-event:hover"], "background"]] },
  { text: [".slack-mentions-only-chip .slack-level-glyph", ".slack-mentions-only-chip"], on: [[[".slack-mentions-only-chip"], "background"]] },
];

test("each theme 4.36 added: the NESTED rows' text reads at AA on its container's tint", () => {
  const map = cascade();
  const problems = [];
  for (const [label, tokens] of THEMES.slice(1)) {
    for (const { text, on } of NESTED) {
      const fg = readColour(tokens, firstSet(map, text, label, "color") ?? "none");
      assert.ok(fg, `${text[0]}: no colour this test can read in ${label}`);
      const opacity = Number(firstSet(map, text, label, "opacity") ?? 1);
      let backs = UNDER.map((under) => readColour(tokens, `var(${under})`).rgb);
      for (const [selectors, property] of on) {
        const value = firstSet(map, selectors, label, property);
        backs = backs.flatMap((back) => (value && paintsOver(tokens, value, back)) || assert.fail(`${selectors[0]}: no ${property} this test can read in ${label}`));
      }
      const worst = Math.min(...backs.map((back) => contrast(composite({ ...fg, alpha: fg.alpha * opacity }, back), back)));
      if (worst < AA) problems.push(`${text[0]} on ${on.at(-1)[0][0]}: ${worst.toFixed(2)}:1 in ${label}`);
    }
  }
  assert.deepEqual(problems, []);
});

// Muted text beside its own label: [the label, what sits beside it]. Each
// pair's label is at least as bright as the muted text in every theme (4.36
// moved the muted side off --overlay-0, so each label moved with it).
const BESIDE = [
  ["public/css/wake.css", ".wake-sec", ".wake-sec .n"],
  ["public/css/wake.css", ".wake-sec", ".wake-empty"],
  ["public/css/wake.css", ".wake-foot .keys code", ".wake-foot .keys"],
  ["public/css/wake.css", ".wake-sleep .lbl", ".wake-sleep .hint"],
  ["public/css/wake.css", ".wake-strip-head", ".wake-strip-more"],
  ["public/css/wake.css", ".wake-new-field", ".wake-new-field em"],
  ["public/css/wake.css", ".wake-pane-header .t", ".wake-pane-header .c"],
  ["public/css/wake.css", ".wake-lrow", ".wake-lrow .trg"],
  ["plugins/slack/styles.css", ".slack-messages-nav-row.is-muted .slack-messages-destination-title", ".slack-messages-nav-row.is-muted .slack-messages-destination-context"],
  ["plugins/requests/styles.css", ".thread-msg .thread-who", ".thread-msg .thread-time"],
];

// The colour token the last rule listing `selector` sets (the cascade's pick).
function colorTokenOf(rel, selector) {
  let token = null;
  for (const { head, body } of rules(read(rel))) {
    if (!head.split(",").map((s) => s.trim()).includes(selector)) continue;
    token = tokenOf(body, "color") ?? token;
  }
  assert.ok(token, `${rel}: no colour rule for ${selector}`);
  return token;
}

test("every theme: a muted count, hint or legend is never brighter than its own label", () => {
  for (const [rel, label, beside] of BESIDE) {
    const [labelToken, besideToken] = [colorTokenOf(rel, label), colorTokenOf(rel, beside)];
    for (const [theme, tokens] of THEMES) {
      const [a, b] = [ratio(tokens, labelToken, "--base"), ratio(tokens, besideToken, "--base")];
      assert.ok(a >= b, `${theme}: ${beside} (${besideToken}, ${b.toFixed(2)}:1) outranks ${label} (${labelToken}, ${a.toFixed(2)}:1)`);
    }
  }
});

// The rules that may still colour with --overlay-0, each with why it is not
// muted text. A new `color: var(--overlay-0)` rule belongs on --text-muted,
// or here with its reason.
const KEPT = new Map([
  [".terminal-title-desc::before", "the | separator"],
  [".wake-row.g-new .g", "a status glyph"],
  [".slack-messages-column-divider, .slack-messages-window-divider", "a divider"],
  [".slack-messages-row-level", "an icon-only toggle"],
  [".slack-messages-row-pin", "an icon-only toggle"],
  [".slack-messages-row-wake", "an icon-only toggle"],
  [".slack-messages-row-wake:disabled", "disabled"],
  [".slack-messages-row-follow", "an icon-only toggle"],
  [".slack-messages-row-follow:disabled", "disabled"],
  [".plan-column-divider", "an aria-hidden divider"],
  [".plan-issue-pool-divider", "an aria-hidden divider"],
  [".plan-issue-reaction-add.is-quiet", "an icon-only button"],
  [".reviews-mi.is-off .t, .reviews-mi.is-off .q", "an aria-disabled menu item"],
  [".wdc-earlier-item::marker", "a list marker"],
]);

test("--overlay-0 colours only the KEPT rules (no text)", () => {
  const found = [];
  for (const rel of sheets()) {
    for (const { head, body } of rules(read(rel))) {
      if (/(?:^|[;\s])color\s*:\s*var\(--overlay-0\)/.test(body)) found.push(head);
    }
  }
  assert.deepEqual(found.filter((selector) => !KEPT.has(selector)), [], "colour muted text with --text-muted");
  assert.deepEqual([...KEPT.keys()].filter((selector) => !found.includes(selector)), [], "a KEPT rule is gone: drop it here");
});
