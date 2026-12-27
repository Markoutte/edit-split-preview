# highlight.js bundle

Vendored highlight.js 11.10.0 (BSD-3-Clause) provides local, offline syntax
highlighting for the code view, Markdown fenced code blocks, HTML previews and
the Quick Look renderer.

`highlight.min.js` is a local browser bundle, not the upstream CDN "common"
build. It was generated with esbuild 0.25.0 as a minified IIFE with the global
`hljs`, targeting ES2018, from the unmodified `highlight.js` 11.10.0 npm
package: `highlight.js/lib/core` plus 59 official language modules. The
original CDN common set is retained, with these additional modules:

`armasm`, `clojure`, `cmake`, `d`, `dart`, `delphi`, `dockerfile`, `elixir`,
`erlang`, `fortran`, `fsharp`, `gradle`, `groovy`, `haskell`, `julia`,
`matlab`, `nim`, `nix`, `ocaml`, `powershell`, `protobuf`, `scala` and
`x86asm`.

The upstream license text is in `../licenses/highlightjs-LICENSE.txt`. No
language grammar is modified here; the added languages are the upstream
modules from the same highlight.js release. The generated file carries the
upstream copyright and license header.

To regenerate, install `highlight.js@11.10.0` and `esbuild@0.25.0`, create an
entry file that requires `highlight.js/lib/core`, registers the chosen
`highlight.js/lib/languages/<id>` modules and exports the core object, then
run:

```bash
npx esbuild entry.js --bundle --minify --format=iife --global-name=hljs \
  --target=es2018 --supported:template-literal=false \
  --outfile=highlight.min.js
```

Prepend the upstream highlight.js banner to the output. The app's language
choices live in `assets/app.js`; native file detection lives in
`src/files.rs`; the standalone Quick Look extension has its own extension map
in `src/macos/quicklook/quicklook.js`.
