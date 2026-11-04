// @ts-check
// devicons.js — file-type icons + colors, so the picker matches neovim's
// neo-tree. The maps are data vendored from nvim-web-devicons @
// 8dcb311b0c92d460fac00eac706abd43d94d68af (default theme;
// https://github.com/nvim-tree/nvim-web-devicons), MIT License, Copyright (c)
// 2023 nvim-tree; the full notice is in THIRD_PARTY_NOTICES.md. The glyphs are
// Nerd Font codepoints rendered via the vendored, subset Symbols Nerd Font
// (public/fonts/symbols-nerd.woff2 → the .nf CSS class; public/fonts/README.md).
// GENERATED from that plugin's data: regenerate from a newer commit (and update
// the commit above) rather than hand-editing the maps.

const DEFAULT = ["\u{f0f6}", "#6d8086"];
const FOLDER_CLOSED = "\u{f07b}";
const FOLDER_OPEN = "\u{f07c}";
const FOLDER_COLOR = "#7ea3c9";

// Folder/expander/updir chrome (also Nerd Font glyphs).
export const EXPANDER_CLOSED = "\u{f105}"; // ›
export const EXPANDER_OPEN = "\u{f107}";   // ⌄
export const UPDIR_GLYPH = "\u{f062}";     // ↑ (go up a directory)
export const FOLDER_GLYPH = FOLDER_CLOSED;  // the 📁 picker button
// The ⚙ workspace-settings button. The Seti "config" gear — already in the
// subset font (it's the yaml/ini/cfg/.gitconfig file-type glyph below), so it
// renders without enlarging the woff2 and survives any future re-subset from
// these maps. Visually matches FOLDER_GLYPH (same flat Nerd Font weight).
export const GEAR_GLYPH = "\u{e615}";

const EXT = {
  "md": ["\u{f48a}", "#DDDDDD"],
  "markdown": ["\u{e609}", "#DDDDDD"],
  "mdx": ["\u{f48a}", "#519ABA"],
  "txt": ["\u{f0219}", "#89E051"],
  "log": ["\u{f0331}", "#DDDDDD"],
  "json": ["\u{e60b}", "#CBCB41"],
  "jsonc": ["\u{e60b}", "#CBCB41"],
  "json5": ["\u{e60b}", "#CBCB41"],
  "js": ["\u{e60c}", "#CBCB41"],
  "mjs": ["\u{e60c}", "#F1E05A"],
  "cjs": ["\u{e60c}", "#CBCB41"],
  "ts": ["\u{e628}", "#519ABA"],
  "tsx": ["\u{e7ba}", "#1354BF"],
  "jsx": ["\u{e625}", "#20C2E3"],
  "vue": ["\u{e6a0}", "#8DC149"],
  "svelte": ["\u{e697}", "#FF3E00"],
  "astro": ["\u{e6b3}", "#E23F67"],
  "css": ["\u{e6b8}", "#663399"],
  "scss": ["\u{e603}", "#F55385"],
  "sass": ["\u{e603}", "#F55385"],
  "less": ["\u{e614}", "#563D7C"],
  "styl": ["\u{e600}", "#8DC149"],
  "html": ["\u{e736}", "#E44D26"],
  "htm": ["\u{e60e}", "#E34C26"],
  "xml": ["\u{f05c0}", "#E37933"],
  "yaml": ["\u{e615}", "#6D8086"],
  "yml": ["\u{e615}", "#6D8086"],
  "toml": ["\u{e6b2}", "#9C4221"],
  "ini": ["\u{e615}", "#6D8086"],
  "cfg": ["\u{e615}", "#6D8086"],
  "conf": ["\u{e615}", "#6D8086"],
  "sh": ["\u{e795}", "#4D5A5E"],
  "bash": ["\u{e760}", "#89E051"],
  "zsh": ["\u{e795}", "#89E051"],
  "fish": ["\u{e795}", "#4D5A5E"],
  "ps1": ["\u{f0a0a}", "#4273CA"],
  "py": ["\u{e606}", "#FFBC03"],
  "rb": ["\u{e791}", "#701516"],
  "go": ["\u{e627}", "#00ADD8"],
  "rs": ["\u{e68b}", "#DEA584"],
  "c": ["\u{e61e}", "#599EFF"],
  "h": ["\u{f0fd}", "#A074C4"],
  "cc": ["\u{e61d}", "#F34B7D"],
  "cpp": ["\u{e61d}", "#519ABA"],
  "hpp": ["\u{f0fd}", "#A074C4"],
  "cs": ["\u{f031b}", "#596706"],
  "java": ["\u{e738}", "#CC3E44"],
  "kt": ["\u{e634}", "#7F52FF"],
  "kts": ["\u{e634}", "#7F52FF"],
  "swift": ["\u{e755}", "#E37933"],
  "m": ["\u{e61e}", "#599EFF"],
  "php": ["\u{e608}", "#A074C4"],
  "lua": ["\u{e620}", "#51A0CF"],
  "vim": ["\u{e62b}", "#019833"],
  "sql": ["\u{e706}", "#DAD8D8"],
  "graphql": ["\u{f20e}", "#E535AB"],
  "gql": ["\u{f20e}", "#E535AB"],
  "prisma": ["\u{e684}", "#5A67D8"],
  "diff": ["\u{e728}", "#41535B"],
  "patch": ["\u{e728}", "#41535B"],
  "csv": ["\u{e64a}", "#89E051"],
  "r": ["\u{f07d4}", "#2266BA"],
  "pl": ["\u{e769}", "#519ABA"],
  "tex": ["\u{e69b}", "#3D6117"],
  "org": ["\u{e633}", "#77AA99"],
  "png": ["\u{e60d}", "#A074C4"],
  "jpg": ["\u{e60d}", "#A074C4"],
  "jpeg": ["\u{e60d}", "#A074C4"],
  "gif": ["\u{e60d}", "#A074C4"],
  "webp": ["\u{e60d}", "#A074C4"],
  "svg": ["\u{f0721}", "#FFB13B"],
  "avif": ["\u{e60d}", "#A074C4"],
  "bmp": ["\u{e60d}", "#A074C4"],
  "ico": ["\u{e60d}", "#CBCB41"],
  "pdf": ["\u{eaeb}", "#B30B00"],
  "zip": ["\u{f410}", "#ECA517"],
  "gz": ["\u{f410}", "#ECA517"],
  "bz2": ["\u{f410}", "#ECA517"],
  "xz": ["\u{f410}", "#ECA517"],
  "7z": ["\u{f410}", "#ECA517"],
  "rar": ["\u{f410}", "#ECA517"],
  "lock": ["\u{e672}", "#BBBBBB"],
  "dart": ["\u{e798}", "#03589C"],
  "ex": ["\u{e62d}", "#A074C4"],
  "exs": ["\u{e62d}", "#A074C4"],
  "eex": ["\u{e62d}", "#A074C4"],
  "elm": ["\u{e62c}", "#519ABA"],
  "clj": ["\u{e768}", "#8DC149"],
  "cljs": ["\u{e76a}", "#519ABA"],
  "hs": ["\u{e61f}", "#A074C4"],
  "scala": ["\u{e737}", "#CC3E44"],
  "jl": ["\u{e624}", "#A270BA"],
  "nim": ["\u{e677}", "#F3D400"],
  "zig": ["\u{e6a9}", "#F69A1B"],
  "wasm": ["\u{e6a1}", "#5C4CDB"],
  "woff": ["\u{f031}", "#ECECEC"],
  "woff2": ["\u{f031}", "#ECECEC"],
  "ttf": ["\u{f031}", "#ECECEC"],
  "otf": ["\u{f031}", "#ECECEC"],
  "eot": ["\u{f031}", "#ECECEC"],
  "mp3": ["\u{f001}", "#00AFFF"],
  "wav": ["\u{f001}", "#00AFFF"],
  "flac": ["\u{f001}", "#0075AA"],
  "ogg": ["\u{f001}", "#0075AA"],
  "mp4": ["\u{e69f}", "#FD971F"],
  "mov": ["\u{e69f}", "#FD971F"],
  "mkv": ["\u{e69f}", "#FD971F"],
  "webm": ["\u{e69f}", "#FD971F"],
  "db": ["\u{e706}", "#DAD8D8"],
  "sqlite": ["\u{e706}", "#DAD8D8"],
  "sqlite3": ["\u{e706}", "#DAD8D8"],
  "ipynb": ["\u{e80f}", "#F57D01"],
  "tf": ["\u{e69a}", "#5F43E9"],
  "edn": ["\u{e76a}", "#519ABA"],
  "nix": ["\u{f313}", "#7EBAE4"],
};

const NAME = {
  "package.json": ["\u{e71e}", "#E8274B"],
  "package-lock.json": ["\u{e71e}", "#7A0D21"],
  "dockerfile": ["\u{f0868}", "#458EE6"],
  "makefile": ["\u{e779}", "#6D8086"],
  ".gitignore": ["\u{e702}", "#F54D27"],
  ".gitattributes": ["\u{e702}", "#F54D27"],
  ".gitconfig": ["\u{e615}", "#F54D27"],
  "tsconfig.json": ["\u{e69d}", "#519ABA"],
  ".env": ["\u{f462}", "#FAF743"],
  ".eslintrc": ["\u{e655}", "#4B32C3"],
  ".prettierrc": ["\u{e6b4}", "#4285F4"],
  "pnpm-lock.yaml": ["\u{e865}", "#F9AD02"],
  "bun.lockb": ["\u{e76f}", "#EADCD1"],
  "go.mod": ["\u{e627}", "#00ADD8"],
  "go.sum": ["\u{e627}", "#00ADD8"],
  ".npmrc": ["\u{e71e}", "#E8274B"],
  ".nvmrc": ["\u{e718}", "#5FA04E"],
  "vite.config.js": ["\u{e8d9}", "#FFA800"],
  "next.config.js": ["\u{e83e}", "#FFFFFF"],
};

// Resolve a filename to { glyph, color } — filename match first (Dockerfile,
// package.json, dotfiles…), then extension, then the neutral default.
export function iconFor(name, isDir, expanded) {
  if (isDir) return { glyph: expanded ? FOLDER_OPEN : FOLDER_CLOSED, color: FOLDER_COLOR };
  const lower = String(name || "").toLowerCase();
  if (NAME[lower]) return { glyph: NAME[lower][0], color: NAME[lower][1] };
  const m = lower.match(/\.([^.]+)$/);
  const ext = m ? m[1] : lower.startsWith(".") ? lower.slice(1) : "";
  if (ext && EXT[ext]) return { glyph: EXT[ext][0], color: EXT[ext][1] };
  return { glyph: DEFAULT[0], color: DEFAULT[1] };
}
