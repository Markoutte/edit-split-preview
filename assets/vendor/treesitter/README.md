# tree-sitter runtime and grammars

Vendored for offline code outline, imports and go-to-definition.

- Runtime: `web-tree-sitter` 0.25.10, MIT. `tree-sitter.js` is a local
  `esbuild --format=iife --global-name=TreeSitter` bundle of that package's
  browser entry point. It is not an upstream release file. `tree-sitter.wasm`
  is the upstream runtime binary.
- Base grammars: `tree-sitter-wasms` 0.1.13, MIT, for Bash, C, C++, CSS, Go,
  HTML, Java, JavaScript, JSON, Kotlin, Objective-C, PHP, Python, Ruby, Rust,
  TSX and TypeScript.
- C# and Swift: `@repomix/tree-sitter-wasms` 0.1.19 (Unlicense redistribution
  wrapper; the C# and Swift grammars themselves are MIT).
- Lua: `@tree-sitter-grammars/tree-sitter-lua` 0.4.1, MIT.
- TOML: `@tree-sitter-grammars/tree-sitter-toml` 0.7.0, MIT.
- Scala: `tree-sitter-scala` 0.24.0, MIT.
- YAML: `@tree-sitter-grammars/tree-sitter-yaml` 0.7.1, MIT.

The Lua, C#, Swift, Scala and TOML binaries in `tree-sitter-wasms` 0.1.13 are
ABI 13. When several languages share one web-tree-sitter runtime, those old
grammars can corrupt later parses (most visibly Lua nested calls). Their builds
above are ABI 14/15 and were verified together with the rest of the set. The
YAML build in `tree-sitter-wasms` 0.1.13 also fails at runtime with
web-tree-sitter 0.25, hence its separate source.

License texts: `LICENSE-web-tree-sitter.txt`, `LICENSE-grammars.txt`,
`LICENSE-repomix.txt`, `LICENSE-c-sharp.txt`, `LICENSE-swift.txt`,
`LICENSE-lua.txt`, `LICENSE-toml.txt`, `LICENSE-scala.txt` and
`LICENSE-yaml.txt`.

The UI loads the runtime and the current language's grammar through the native
bridge (`read-asset`), so it works from the `file://` asset bundle without a
local HTTP server. Grammars are loaded lazily and only by the code-navigation
feature.
