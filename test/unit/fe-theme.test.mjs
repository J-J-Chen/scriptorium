// The colour theme (phase 4 increment 4.36, public/js/core/theme.js): dark by
// default and on anything unreadable, light and system stored per browser,
// system following prefers-color-scheme live, another tab's choice followed,
// listeners told only of a change, and index.html's pre-paint script resolving
// every case exactly as the module does. Fake window and document; smoke G13
// drives the real page and Settings.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { THEME_STORAGE_KEY, normalizeThemeChoice, resolveTheme } from "../../public/js/core/theme.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let instance = 0;

// A fresh module (its own choice/listeners) over a fake page.
async function page({ stored = null, light = false, throwOnRead = false, throwOnWrite = false } = {}) {
  const store = new Map(stored == null ? [] : [[THEME_STORAGE_KEY, stored]]);
  const windowListeners = new Map();
  const mediaListeners = [];
  const media = { matches: light, addEventListener: (type, fn) => type === "change" && mediaListeners.push(fn) };
  globalThis.document = { documentElement: { dataset: {} } };
  globalThis.window = {
    localStorage: {
      getItem: (key) => {
        if (throwOnRead) throw new Error("SecurityError");
        return store.has(key) ? store.get(key) : null;
      },
      setItem: (key, value) => {
        if (throwOnWrite) throw new Error("QuotaExceededError");
        store.set(key, String(value));
      },
    },
    matchMedia: (query) => {
      assert.equal(query, "(prefers-color-scheme: light)");
      return media;
    },
    addEventListener: (type, fn) => windowListeners.set(type, fn),
  };
  instance += 1;
  const theme = await import(`../../public/js/core/theme.js?page=${instance}`);
  return {
    theme,
    store,
    shown: () => globalThis.document.documentElement.dataset.theme,
    setOsLight(value) {
      media.matches = value;
      for (const fn of mediaListeners) fn();
    },
    otherTab(value) {
      store.set(THEME_STORAGE_KEY, value);
      windowListeners.get("storage")?.({ key: THEME_STORAGE_KEY });
    },
  };
}

test("choices: anything unknown is dark; system resolves by the OS preference", () => {
  assert.equal(THEME_STORAGE_KEY, "report-viewer-theme-v1");
  for (const junk of [null, undefined, "", "Light", "auto", 1]) assert.equal(normalizeThemeChoice(junk), "dark");
  assert.equal(resolveTheme("light", false), "light");
  assert.equal(resolveTheme("dark", true), "dark");
  assert.equal(resolveTheme("system", true), "light");
  assert.equal(resolveTheme("system", false), "dark");
});

test("default: no stored choice, a junk one or an unreadable storage shows dark", async () => {
  for (const options of [{}, { stored: "sepia" }, { throwOnRead: true }, { light: true }]) {
    const p = await page(options);
    assert.equal(p.theme.initTheme(), "dark", JSON.stringify(options));
    assert.equal(p.shown(), "dark");
    assert.equal(p.theme.readThemeChoice(), "dark");
    assert.equal(p.store.has(THEME_STORAGE_KEY) && p.store.get(THEME_STORAGE_KEY) !== "sepia", false, "boot writes nothing");
  }
});

test("setThemeChoice stores and shows it; listeners hear changes only", async () => {
  const p = await page();
  const heard = [];
  p.theme.onThemeChange((theme) => heard.push(theme));
  p.theme.onThemeChange(() => {
    throw new Error("a broken listener");
  });
  p.theme.initTheme();
  assert.deepEqual(heard, [], "boot is not a change");
  assert.equal(p.theme.setThemeChoice("light"), "light");
  assert.equal(p.shown(), "light");
  assert.equal(p.store.get(THEME_STORAGE_KEY), "light");
  p.theme.setThemeChoice("light");
  assert.equal(p.theme.setThemeChoice("bogus"), "dark");
  assert.equal(p.store.get(THEME_STORAGE_KEY), "dark");
  assert.deepEqual(heard, ["light", "dark"]);
});

test("system follows the OS live; light and dark ignore it", async () => {
  const p = await page({ stored: "system", light: true });
  assert.equal(p.theme.initTheme(), "light");
  p.setOsLight(false);
  assert.equal(p.shown(), "dark");
  p.theme.setThemeChoice("light");
  p.setOsLight(false);
  assert.equal(p.shown(), "light");
});

test("a failed write still applies for this tab; another tab's choice is followed", async () => {
  const failing = await page({ throwOnWrite: true });
  failing.theme.initTheme();
  assert.equal(failing.theme.setThemeChoice("light"), "light");
  assert.equal(failing.theme.readThemeChoice(), "light");
  const p = await page();
  p.theme.initTheme();
  p.otherTab("light");
  assert.equal(p.shown(), "light");
  assert.equal(p.theme.readThemeChoice(), "light");
});

test("index.html's pre-paint script resolves every case as the module does", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  const source = /\/\/ Pre-paint theme[\s\S]*?\}\)\(\);/.exec(html)?.[0];
  assert.ok(source, "the pre-paint theme block");
  assert.ok(source.includes(`"${THEME_STORAGE_KEY}"`), "the same storage key");
  for (const stored of [null, "dark", "light", "system", "junk"]) {
    for (const light of [false, true]) {
      const attrs = {};
      vm.runInNewContext(source, {
        localStorage: { getItem: () => stored },
        window: { matchMedia: () => ({ matches: light }) },
        document: { documentElement: { setAttribute: (name, value) => { attrs[name] = value; } } },
      });
      const want = resolveTheme(stored, light);
      // Dark is the stylesheet's default: the script sets only light.
      assert.equal(attrs["data-theme"] ?? "dark", want, `${stored} / OS ${light ? "light" : "dark"}`);
    }
  }
});
