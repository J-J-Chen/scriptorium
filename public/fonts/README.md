# public/fonts

`symbols-nerd.woff2` is a subset of **Symbols Nerd Font Mono** from
[Nerd Fonts](https://github.com/ryanoasis/nerd-fonts), vendored at a pinned
version: v3.2.1. `public/css/windows.css` loads it as the `.nf` font, and the file
picker draws the file-type icons of `public/js/devicons.js` with it. Its
licenses (MIT for the font; each glyph set's own) are in
[`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).

It holds 87 glyphs: 31 Seti-UI, 10 Nerd Fonts originals, 19 Devicons, 14
Font Awesome, 8 Material Design, 3 Octicons, 1 Codicons and 1 Font Logos.

## Rebuilding the subset

Take the font from the same release, `SymbolsNerdFontMono-Regular.ttf` in the
`NerdFontsSymbolsOnly.zip` asset of
<https://github.com/ryanoasis/nerd-fonts/releases/tag/v3.2.1>, and install
fontTools with brotli (`pip install fonttools brotli`). Then, from the checkout:

```sh
# Every codepoint devicons.js names (its \u{...} escapes), as U+XXXX,U+YYYY,...
unicodes=$(grep -oE '\\u\{[0-9a-fA-F]+\}' public/js/devicons.js \
  | sed -E 's/\\u\{([0-9a-fA-F]+)\}/U+\1/' | sort -u | paste -sd, -)
pyftsubset SymbolsNerdFontMono-Regular.ttf --unicodes="$unicodes" \
  --flavor=woff2 --output-file=public/fonts/symbols-nerd.woff2
```

The committed subset predates the current `devicons.js` maps:

- 5 codepoints the maps name (`U+E6B8`, `U+E80F`, `U+E83E`, `U+E865`,
  `U+E8D9`) are newer than Nerd Fonts 3.2.1, so they are not in the font, and
  those icons render with the fallback font. Covering them means moving to a
  newer Nerd Fonts release and updating `THIRD_PARTY_NOTICES.md` for it.
- 4 glyphs in the font (`U+F016`, `U+F0AA`, `U+F115`, `U+F148`) are no longer
  named anywhere. A rebuild from 3.2.1 drops them.

If you move to another Nerd Fonts version, re-check the glyph-set table and the
copyright lines in `THIRD_PARTY_NOTICES.md` against that tag's `LICENSE`,
`license-audit.md` and `src/glyphs/*/LICENSE*`.
