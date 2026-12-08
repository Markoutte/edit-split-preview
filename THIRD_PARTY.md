# Third-party components

Markdown Viewer owes a lot to these projects. Their distributions are vendored
under `assets/vendor/` and are unmodified upstream builds. Upstream license
texts are collected in `assets/vendor/licenses/`.

| Component | Version | License | Upstream |
| --- | --- | --- | --- |
| [marked](https://github.com/markedjs/marked) | 12.0.2 | MIT | <https://github.com/markedjs/marked> |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.1.6 | MPL-2.0 OR Apache-2.0 | <https://github.com/cure53/DOMPurify> |
| [Mermaid](https://github.com/mermaid-js/mermaid) | 11.4.1 | MIT | <https://github.com/mermaid-js/mermaid> |
| [KaTeX](https://katex.org/) | 0.16.11 | MIT | <https://github.com/KaTeX/KaTeX> |
| [CodeMirror](https://codemirror.net/5/) | 5.65.16 | MIT | <https://github.com/codemirror/codemirror5> |
| [highlight.js](https://highlightjs.org/) | 11.10.0 | BSD-3-Clause | <https://github.com/highlightjs/highlight.js> |

## Notes

- **DOMPurify** is dual-licensed under MPL-2.0 or Apache-2.0. The MPL-2.0
  license text is included.
- **KaTeX fonts** are distributed with KaTeX. Individual font files carry
  their own upstream licenses (largely SIL Open Font License 1.1); the SIL OFL
  1.1 text is included as `OFL-1.1.txt`. See the
  [KaTeX repository](https://github.com/KaTeX/KaTeX) for details.
- **Mermaid**'s DOMpurify and other transitive dependencies are bundled inside
  its official `mermaid.min.js` distribution and remain subject to their own
  licenses.
- The KaTeX stylesheet references the vendored font files. The HTML exporter
  embeds the woff2 files as data URIs; the upstream license terms still apply.
- The application icon (`assets/icon.svg`, plus the macOS `assets/icon.icns`
  and `assets/icon-1024.png` rendered from it) and all application code are
  original work, licensed MIT with the rest of this project.

## Rust dependencies

The native shells are built with the Rust crates below. They are fetched by
Cargo during the build rather than vendored in this repository; their license
texts are available from their upstream projects.

| Crate | Version | License | Platforms |
| --- | --- | --- | --- |
| [gtk-rs](https://gtk-rs.org/) | 0.18 | MIT | Linux |
| [webkit2gtk-rs](https://github.com/tauri-apps/webkit2gtk-rs) | 2.0 | MIT | Linux |
| [serde_json](https://github.com/serde-rs/json) | 1 | MIT OR Apache-2.0 | both |
| [regex](https://github.com/rust-lang/regex) | 1 | MIT OR Apache-2.0 | both |
| [base64](https://github.com/marshallpierce/rust-base64) | 0.22 | MIT OR Apache-2.0 | both |
| [mime_guess](https://github.com/abonander/mime_guess) | 2 | MIT | both |
| [tempfile](https://github.com/Stebalien/tempfile) | 3 | MIT OR Apache-2.0 | both |
| [cc](https://github.com/rust-lang/cc-rs) | 1 | MIT OR Apache-2.0 | macOS build script |

## macOS system frameworks

The macOS build links Apple's AppKit and WebKit frameworks from the operating
system. They are not bundled or redistributed with this project; using them is
governed by the macOS SDK license that accompanies Xcode.
