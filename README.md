# ESP

A small, fast, **native** Markdown, **plain text**, CSV, **todo.txt**, **HTML**
and **Graphviz DOT** reader and editor for **Linux, macOS and Windows**, written
in **Rust**, with built-in read-only **PDF**, **EPUB** and **CBZ** viewers and
code navigation for source files. The window is GTK 3 + WebKit2GTK on Linux,
AppKit + WKWebView on macOS, and Win32 + WebView2 on Windows. Rendering is
powered by bundled Mermaid, Graphviz/Vis.js, KaTeX, marked, CodeMirror, PDF.js
and tree-sitter — no Electron, no Node runtime, no network access required.
On macOS, a bundled Quick Look extension previews Markdown, TSV, EPUB, CBZ
and Graphviz `.gv` files with the space bar in Finder.

![ESP in split view](docs/screenshot.png)

## Features

**Reading**
- Live split view with a draggable divider and content-aware synchronised scrolling: the preview follows the text around the editor cursor when it is active, and otherwise keeps visible text aligned from the top edge.
- Mermaid diagrams in fenced `mermaid` blocks, rendered lazily, cached and
  theme-aware, with clear error messages for invalid diagrams.
- KaTeX math: inline `$…$`, display `$$…$$`, and the `\(…\)` / `\[…\]`
  delimiters. Code spans and code fences are never treated as math.
- GFM tables, task lists, strikethrough, autolinks, syntax-highlighted
  code blocks and local images.
- Click task-list checkboxes directly in the preview; changes are written back
  to the Markdown source and can be undone.
- Click any image or Mermaid diagram for a focused viewer with wheel/button
  zoom, drag-to-pan, fit-to-screen and actual-size controls.
- CSV/TSV table preview with sticky headers, row numbers, numeric alignment,
  ragged-row warnings, horizontal scrolling and optional per-column filtering
  with numeric/date comparisons plus fuzzy and regex text search.
- Click a CSV column header to sort and select it. Ctrl-click (⌘-click) adds
  or removes columns for comparison. A **Chart** button appears in the status
  bar when the selected columns can be charted.
- A single column opens a numeric line chart or a categorical frequency chart.
  Multiple selected columns open a combined line chart: pick the X axis in the
  chart modal and all selected numeric columns become Y series. Series share
  one Y scale, so compare values with the same unit.
- Hover any chart for an exact readout: a crosshair and point highlight show the
  row or X value and every series value. Frequency bars show the category count
  and share.
- CSV options for separator (auto, comma, semicolon, tab, pipe or custom),
  quote character, first-row header, whitespace trimming, empty rows, row
  numbers and cell wrapping. Settings are remembered.
- Front matter is hidden from the preview but preserved in the editor.
- **Todo.txt** files get a dedicated task view. Priorities, completion state,
  creation/completion dates, projects (`+Project`), contexts (`@context`) and
  `key:value` metadata such as `due:2026-12-31` are parsed and shown as chips.
  Filter by open/done/all, search, and sort by file order, priority, due date,
  age or alphabetically. Completed tasks stay in the file and are styled as
  done instead of disappearing.
- **Graphviz DOT** files (`.dot`, `.gv`) open in an interactive Vis.js
  network. Drag to pan, scroll or use the status-bar buttons to zoom and fit,
  switch between Graphviz, hierarchical, force-directed and circular layouts,
  and search for a node or edge to focus it. The `layout=` attribute selects
  the Graphviz engine used by the Graphviz layout. Invalid DOT shows the
  Graphviz error and the source.
- **PDF** files render locally with PDF.js: lazy page rendering, selectable text
  layers, zoom and fit-to-width, page navigation and the document's contents
  outline when the PDF contains one.
- **EPUB** books are read directly from the ZIP container: the package spine is
  followed in order, XHTML is sanitized, CSS and images are rewritten to local
  blob URLs, internal chapter links work, and the table of contents and book
  metadata are shown in the toolbar.
- **CBZ** comic archives open as a vertically scrolling sequence of images in
  natural filename order, with page navigation, a jump-to-page field and the
  same zoomable lightbox as other images.
- **Code navigation** for source files: the **Outline** button opens a sidebar
  with the nested symbol outline and the file's imports (including JavaScript
  and Python import bindings, Rust `use` declarations, Go import specs, C/C++
  includes and the other grammar's module syntax). Click a symbol to jump to
  it; click an import to follow it. <kbd>F12</kbd> or
  <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+click on an identifier jumps to its definition.
  Local declarations are resolved first, then relative/package imports and
  finally a bounded project scan (same package, headers, classes). The sidebar
  filters as you type and updates after edits.
- Light and dark reading themes, 60–300 % zoom.

**Editing**
- CodeMirror editor with Markdown highlighting, line wrapping, bracket
  matching, active-line highlight and undo/redo.
- Continue bullet, ordered and task lists automatically with <kbd>Enter</kbd>.
- Markdown shortcuts for bold, italic and links. Typing Markdown formatting
  pairs — `()`, `[]`, `{}`, quotes, `**`, `~~`, `__`, backticks and `$$`
  (inline/display math) — inserts the closing character automatically, and
  typing a formatting character with text selected wraps the selection instead
  of replacing it.
- HTML and inline-style autocomplete in the Markdown editor: typing after `<`
  suggests known tags, typing an attribute suggests supported attributes, and
  inside `style="…"` it suggests allowed CSS properties and their values.
  <kbd>Ctrl</kbd> <kbd>Space</kbd> opens suggestions on demand; <kbd>↑</kbd> /
  <kbd>↓</kbd> and <kbd>Enter</kbd>/<kbd>Tab</kbd> accept.
- Simple HTML/style syntax checking underlines unknown tags, typos in
  attributes (for example `sylle` → `style`), unclosed tags, unknown or invalid
  style declarations, and shows a clickable issue list at the top of the
  preview.
- Add tasks directly in the todo.txt preview. Click a task's text, priority,
  dates or any `+project` / `@context` / `key:value` chip to change it, or use
  the **+ tag** button and the delete button on each row. Editing a tag or
  adding a new one suggests existing tags; the header and add field stay fixed
  while the task list scrolls, and list edits are flushed to disk immediately
  instead of waiting for autosave. Date labels and
  date-valued tags such as `due:2026-12-12` open a small floating calendar with
  month navigation, **Today** and **Clear/Remove**; typing a date key such as
  `due:` in a task or tag field opens the same calendar. Shift-click a date tag
  to edit its raw text instead.
- CSV/TSV files are edited as raw text with wrapping off; the table preview
  updates live. Word counts become row/column counts.
- Live word/line count, cursor position and dirty-state indicator.
- Find in the raw text or the Markdown preview with a floating bar: exact
  matching first, a fuzzy fallback, match count and previous/next navigation.
  The raw-text bar also accepts regular expressions. <kbd>Ctrl</kbd>
  <kbd>F</kbd> follows the focused pane in split view.

**Files and the workspace**
- All platforms use a unified workspace: open documents and folder roots
  share the left sidebar, and one document is shown at a time. There is no
  horizontal tab strip. Open files are listed first under **Open files**;
  folders are listed below under **Folders**. Each open document keeps its own
  editor, preview, dirty state, save state and file monitor while it stays
  open.
- Every workspace can live in its own native window. <kbd>⌘</kbd>
  <kbd>Shift</kbd> <kbd>N</kbd> on macOS and <kbd>Ctrl</kbd>
  <kbd>Shift</kbd> <kbd>N</kbd> on Linux and Windows open a second window with
  a separate set of open files, folder roots, editor and preview. All open
  windows are remembered and restored with their workspace on the next launch;
  on macOS and Windows their size and position are restored as well (Linux
  restores each window's size; Wayland leaves placement to the compositor).
  Quitting saves every window.
- **Open Folder…** adds a folder root without leaving the window. Roots are
  multi-root: each expands and collapses from its chevron, loads children
  lazily and starts expanded. A single click on a tree file opens it in one
  reusable preview slot, so choosing several tree files in a row never
  accumulates tabs. Files opened with **Open**, the command line, recent
  files or a new document stay listed until closed. Closing a root removes
  only the root; documents opened from it stay under **Open files**.
- For Markdown, EPUB and PDF files, the table of contents is shown as
  expandable child items under the file in **Open files**: Markdown headings,
  EPUB chapters and the PDF outline. Clicking an entry jumps to that heading,
  chapter or page.
- Hover a file or folder-root row to reveal its **×** close button (it is also
  reachable from the keyboard when the row is focused). Closing the active
  document shows the next open document, or the welcome screen when none are
  left. The refresh button reloads a folder's children.
- Closing the last open document with <kbd>Ctrl</kbd> <kbd>W</kbd> leaves the
  window open on the welcome screen instead of closing the window. Pressing
  <kbd>Ctrl</kbd> <kbd>W</kbd> again on the welcome screen closes the window.
  Closing one of several windows removes it from the saved set; quitting the
  app saves every remaining window for the next launch.
- **New File** (the welcome-screen button, or <kbd>Ctrl</kbd> <kbd>T</kbd>)
  creates an untitled Markdown document right away; **New Document…**
  (<kbd>Ctrl</kbd> <kbd>N</kbd>) also lets you pick the initial type (Markdown,
  plain text, CSV, todo.txt, HTML or Graphviz DOT).
  New untitled documents are backed up automatically in the app's temporary
  drafts folder, as extensionless files so they survive closing the app and
  are restored on the next launch. While the document is unsaved, its type can
  be changed from the status bar. **Save As…** (or **Save**) picks the type
  from the chosen file extension and removes the temporary copy.
- The open documents, their order and the active document, together with the
  folder roots, are remembered and reopened on the next launch. Missing files
  and folders are skipped. All windows are restored with their workspace; on
  macOS and Windows their position and size are restored too. Explicit file or
  folder arguments from a cold launch are added to the first restored window.
- Native open/save dialogs, Save As, and a proper discard/save prompt when
  closing a document or a window with unsaved changes. Closing the window with
  several modified documents offers **Save All**. The open dialog lists every
  file: unknown formats are not filtered out, they open in the text or binary
  view. With only one document open, **Open** (<kbd>Ctrl</kbd> <kbd>O</kbd>)
  replaces that document in place; once several documents are open it adds a
  new one.
- Atomic saves. File permissions and the original LF/CRLF line endings are
  preserved.
- Autosave writes changes to existing files about a second after you stop
  typing. It is on by default and can be turned off in **Settings**
  (<kbd>Ctrl</kbd> <kbd>,</kbd>). New, unsaved documents use a temporary draft
  and still ask for a real path on Save.
- Editor and preview font families and sizes can be changed in **Settings** and
  are remembered between sessions.
- **Interface language** in **Settings** offers **System**, **English**,
  **Русский** and **中文**. System follows the operating-system locale. The
  choice applies immediately to the web UI and native menus; native dialogs
  and file choosers follow the same language. Document text, file names and
  preview content are never translated, and the choice is remembered per user.
- Automatic reload when a file changes on disk while clean; a banner offers a
  reload when local edits would be lost.
- Recent files, drag and drop, single-instance handling and opening files from
  the file manager. Markdown, plain text, CSV, TSV, todo.txt, HTML and
  Graphviz DOT files are supported. PDF, EPUB and CBZ files open in their
  read-only viewers.
  A file named `todo.txt`, `done.txt`, `*.todo.txt`, `*.todotxt` or `*.todo`
  opens in the todo view; every other `.txt` file opens as plain text.
  `.dot` and `.gv` files open in the Graphviz view; `.html`, `.htm` and
  `.xhtml` files open as editable HTML pages.
- Export the rendered document as one portable HTML file. Local images and
  KaTeX fonts are embedded; remote images stay remote. CSV tables export as
  static HTML tables.
- **Footnotes** in the status bar open a per-document footnote panel. Select
  text in the editor or preview, right-click it and choose **Add footnote** (or
  open the panel and click **Add footnote**), add a text footnote and
  optionally record voice notes with the microphone. The selection menu also
  offers Cut, Copy, Paste and Select All where the surface supports editing.
  Wavy underlines and numbered markers appear
  in the Markdown/HTML preview; click one to read it, play its audio or edit it.
  Footnotes are stored in the application state folder and follow the document
  through Save As. The panel imports text-viewer's `Footnotes` Markdown export
  and exports a ZIP archive containing the same-compatible `Footnotes.md`, a
  fingerprint manifest and the voice recordings.

![Open files and folder roots in the unified workspace sidebar](docs/workspace.png)

**Workspace**
- **Open Folder…** (<kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>O</kbd>, or
  <kbd>⌘</kbd> <kbd>Shift</kbd> <kbd>O</kbd> on macOS) adds a folder root to
  the current window; opening another folder adds a second root rather than a
  new window.
- A collapsible sidebar sits on the left. Use the chevron at its top to hide it
  and the small button on the left edge to bring it back. The sidebar header
  has **Open file** and **Open folder** buttons, plus a refresh button for
  folder children.
- Markdown, CSV, todo.txt, HTML and Graphviz DOT files keep their rich views;
  PDF, EPUB and CBZ files open in their read-only viewers.
  Plain `.txt` files and every other readable text or source file open in a
  plain code view with local syntax highlighting, line numbers and no split
  preview. Choose the encoding, syntax type, toggle visible whitespace and wrap
  long lines from the status bar. Picking the type by hand is useful for
  extension-less files. The syntax menu and the bundled highlight.js build
  cover JavaScript/TypeScript/JSX/TSX, HTML, CSS, JSON, XML, Python, Rust, Go,
  C, C++, C#, Java, Kotlin, Scala, Swift, Objective-C, PHP, Ruby, Perl, Lua,
  Shell, PowerShell, Groovy, SQL, Dart, Elixir, Erlang, Haskell, Clojure, F#,
  OCaml, Julia, R, MATLAB, Fortran, Delphi/Object Pascal, Visual Basic .NET,
  Nim, D, x86 and ARM assembly, WebAssembly, YAML, TOML, Diff, Makefile,
  CMake, Gradle, Dockerfile, GraphQL, Protocol Buffers and Nix. No network
  access or external highlighter is used. Both light and dark token palettes
  ship at once and follow the active app theme, and the base code text uses the
  theme's foreground color, so source files stay readable while the theme is
  toggled. When the type is
  JSON, the **jq** button runs a filter locally through the `jq` executable
  without modifying the document; if `jq` is missing, the panel shows the
  install command for the current platform.
- Code outline, imports and go-to-definition use bundled tree-sitter WASM
  grammars for JavaScript/TypeScript/JSX, Python, Rust, Go, Java, C/C++,
  Objective-C, C#, Kotlin, Swift, Scala, PHP, Ruby, Lua, Shell, HTML, CSS,
  JSON, TOML and YAML.
  The grammars load lazily for the current language; no network access or
  external language server is required. Other highlighted languages open with
  syntax highlighting but do not offer the outline and go-to-definition
  panel.
- HTML pages open in the normal editor with a live visual preview in split or
  preview mode. The preview is sandboxed and does not execute scripts; a
  `<base>` for the page directory is added so relative images and stylesheets
  load, while in-page `#anchor` links still scroll inside the preview. HTML
  pages are editable and save like Markdown documents.
- The status bar's **Second file** button opens one companion file (CSS,
  JavaScript, HTML or text) in an editor below an HTML page. The same button
  hides and shows that pane. CSS edits are injected into the live preview as
  you type, so a page and its stylesheet can be edited side by side.
- Preview scripts are off by default. The **Run JS** status-bar toggle executes
  the page and the edited companion script in a sandboxed iframe with an opaque
  origin; the native bridge and parent document stay inaccessible. Use it only
  for trusted local pages.
- PNG, JPEG, GIF, WebP, BMP, ICO, TIFF, AVIF, HEIC/HEIF and SVG files open
  with an image preview. Image documents keep the usual **Edit**, **Split** and
  **Preview** switch: Preview shows the image, Edit shows its source (the code
  editor for SVG, the editable hex view for raster formats), and Split shows
  both side by side. The format name is shown at the right of the status bar.
- Binary and other unsupported files open in a read-only hex preview instead of
  being rejected. It follows the layout of `hexyl` with an offset column, two
  groups of eight hex bytes, an ASCII panel and distinct colours for printable
  characters, whitespace, control bytes and non-ASCII data. The offset field,
  **Jump** button and previous/next line buttons live in the status bar. The
  offset is shown in decimal and also accepts `0x` hex or `KiB`/`MiB` input.
  The line buttons move one line (16 bytes) at a time; the status bar shows the
  visible byte interval and file size. A native cache of 200 MiB is used by
  default (configurable in **Settings**, 1–512 MB); only a 4 MiB window is sent
  to the UI at a time. Click a byte or drag a range in either the hex or ASCII
  panel to open the byte editor. Enter hex bytes or text (with `\xNN` escapes)
  of the same length as the selection; edits are written to the file
  immediately. The search bar scans the file for text (ASCII case-insensitive)
  or hex bytes and jumps to the match. **Open as text** in the status bar
  reopens the file in the plain text editor when the binary detection was too
  strict; switching back to the hex view is not offered. Binary documents
  remain preview-only for the normal save/export pipeline until they are
  opened as text.
- Encodings are detected on open (UTF-8, UTF-8 with BOM, UTF-16 LE/BE and
  ISO-8859-1) and reused when the file is saved, so UTF-16 and Latin-1 source
  files survive editing without being converted.

**Native shell**
- Flat, title-less header integrated with the document surface on all three
  platforms. There is no horizontal tab strip: the traffic lights (macOS) or
  window controls (Windows and Linux) sit over the 32 pt header, which carries
  icon-only New file, Open and Save buttons, the centered view switch and the
  theme toggle; it fades from the surface colour to clear so Markdown content
  scrolls underneath it. CSV documents keep the header solid and dock their
  sticky table header directly below it.
- Windows is a title-less Win32 window with native resize borders, rounded
  corners, Snap and per-monitor DPI. The header and window controls are drawn
  by the shared web UI, so content scrolls under the fading header on Windows
  too; drag the header to move the window, and double-click it to maximise.
  Minimise/maximise/close use the native DWM behaviour of a standard window.
  A `⋯` button opens a native menu for **New Window**, **Open Folder**,
  **Reload**, **Export as HTML**, **Keyboard shortcuts**, **Settings** and
  **About**.
- Native menus, About panel and file choosers on all platforms. The macOS
  bundle registers Markdown, CSV, TSV and plain-text documents with Finder; the
  Windows installer registers them under **Open with** (and can become the
  default handler with `-SetDefault`).
- Follows the system light/dark theme by default; on macOS and Windows,
  appearance changes while the app is running are applied immediately. Choosing
  a theme explicitly is remembered and overrides the system; **View → Use
  System Appearance** on macOS returns to following it.
- Keyboard-first, but everything important has a button or a menu item.

![ESP on macOS with the fading header](docs/macos.png)

![ESP on Windows: title-less window and fading header](docs/windows.png)

## Quick Look on macOS

ESP ships a Quick Look preview extension inside `ESP.app`. Select a supported
file in Finder and press <kbd>Space</kbd> to read it without opening the full
application. The extension requires macOS 12 or newer; the ESP app itself
still runs on macOS 11.

- **Markdown** (`.md`, `.markdown`) renders with GFM tables, task lists,
  KaTeX math, Mermaid diagrams and highlighted code. Links open in the default
  browser. Relative images are read next to the document when macOS allows
  access; otherwise a placeholder is shown.
- **TypeScript** (`.ts`, `.mts`, `.cts`, `.tsx`) renders as highlighted source.
  macOS assigns `.ts` and `.mts` to MPEG video, so the extension inspects the
  file first; a real MPEG-TS/AVCHD transport stream plays in a native video
  view instead of being shown as text.
- **Source code** — the programming languages in the syntax menu preview with
  the bundled highlight.js build, together with Makefile, CMake (`.cmake`),
  Gradle, Dockerfile (`.dockerfile`), GraphQL, Protocol Buffers and Nix.
  Markup and data formats (HTML, XML, CSS, JSON, YAML, TOML, Properties and
  Diff) keep their system previews. Extensions that macOS shares with another
  format also stay with the system: `.m`/`.mm` (MATLAB/Objective-C), `.r` (R/Rez),
  `.fs` (F#/GLSL), `.exs` (Elixir/Logic), `.asm` (assembly/MIPS), `.edn`
  (Clojure/Adobe EDN) and `.gsh` (Groovy/GLSL). Extensionless `Dockerfile`
  and `CMakeLists.txt` are not claimed either. These languages still open with
  highlighting inside ESP.
- **TSV** renders as a table with a row-number column.
- **EPUB** follows the package spine and renders chapters, book metadata,
  internal links and embedded images in a single scrolling view.
- **CBZ** shows the pages in natural filename order; the archive is subject to
  the same 2,000-page and 512 MB limits as the in-app viewer.
- **Graphviz** `.gv` files render as a static SVG graph.

The extension is registered the first time ESP is opened. On macOS 15 and
later, if the preview is not offered, enable **ESP Quick Look** in **System
Settings → General → Login Items & Extensions → Quick Look**. From a terminal
the equivalent command is:

```bash
pluginkit -e use -i io.mdtool.MarkdownViewer.QuickLook
```

The preview is deliberately read-only and lighter than the editor. CSV and
generic `.txt` files still use the system's built-in previewers (macOS handles
those types internally), and `.dot` belongs to Microsoft Word's template type;
PDFs, images and the shared-extension exceptions listed above also keep their
system previews. Open them in ESP for the full in-app viewer. Editing, CSV
charts and filters, code outline navigation, footnotes, zoom controls and the
EPUB table of contents are not available in Quick Look.

## Todo.txt

Files named `todo.txt`, `done.txt`, `*.todo.txt`, `*.todotxt` or `*.todo`
open as a live todo.txt task list. The rules follow the
[todo.txt format](https://github.com/todotxt/todotxt):

- One non-empty line is one task.
- An optional priority is an uppercase letter in parentheses at the start:
  `(A) Call Mom`.
- An optional `YYYY-MM-DD` creation date comes next (or first when there is no
  priority). Completed tasks start with a lowercase `x` and may carry a
  completion date, so `x 2026-12-09 2026-12-01 Call Mom` keeps both dates.
- `+Project`, `@context` and `key:value` metadata can appear anywhere after
  the dates. Every `key:value` pair is shown as a chip; `due:YYYY-MM-DD` is
  highlighted when it is overdue or due today. Clicking any date-valued tag
  opens the floating calendar and updates that tag.
- Completing a task stamps today's date and keeps its priority in the
  recommended `pri:A` form. Un-completing it restores `(A)`.
- New tasks get today's creation date automatically; click the **Created**
  chip to change or clear it. While adding a task, typing `@` or `+` suggests
  contexts or projects already used in the file; use arrow keys and
  <kbd>Enter</kbd>/<kbd>Tab</kbd> to pick one.
- Subtasks are stored with two ordinary metadata tags: a parent receives
  `id:N` only while it has at least one subtask, and each subtask carries
  `p:N` pointing back to that parent's id. Use the **+** action on a task to
  add a subtask; subtasks are indented under their parent in the preview,
  can be collapsed, and can themselves have nested subtasks. Removing or
  detaching the last subtask removes the parent's `id:N` tag. Deleting a
  parent keeps its subtasks as top-level tasks by removing their `p:N` tags.
  In the **Today** view, tasks due today or overdue bring all of their subtasks
  with them, and a subtask due today or overdue is shown together with its
  whole parent chain, but not its sibling subtasks that are not due yet.

The todo view is an editing surface for the same plain text file: every change
is written back to the editor and can be undone with the normal undo command.
Adding a task appends a line; deleting a task asks for a second click on the
trash button, and `Ctrl+Z` / `⌘Z` brings it back.

## Graphviz DOT

`.dot` and `.gv` files are rendered as an interactive graph in the preview
pane. Graphviz parses the source and provides the default layout; Vis.js
handles drawing, dragging, selection and zooming.

- **Layouts:** choose Graphviz, hierarchical, force-directed or circular from
  the **Layout** button in the status bar. The Graphviz option honours the
  `layout=` attribute (`dot`, `neato`, `fdp`, `sfdp`, `twopi`, `circo`,
  `osage` or `patchwork`).
- **Navigation:** drag to pan, scroll to zoom, and use the status-bar **−**,
  **+** and **Fit** buttons.
- **Search:** the **Find** button opens a search panel matching node labels,
  node IDs, edge labels and both endpoints. Selecting a result highlights it
  and moves the view to the node or edge.
- The status bar shows the node/edge count and the active layout.
- Graphviz defaults are preserved. The canvas, default node fills, borders,
  labels and edges follow the app theme; colors explicitly set in the DOT
  source are kept. A DOT file with its own background and colors keeps that
  palette when the app theme changes, while `examples/graph-plain.dot` switches
  with the app.
- **Export as HTML** embeds a static Graphviz SVG of the graph.
- Invalid DOT keeps the source visible under a Graphviz error message.

## Requirements

### Linux

- **GTK 3** and **WebKit2GTK 4.1**
- Rust and Cargo (install with [rustup](https://rustup.rs))

On Debian/Ubuntu:

```bash
sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev
```

Tested with Rust 1.100, GTK 3.24 and WebKitGTK 2.52 on Ubuntu 26.04.

### macOS

- macOS 11 or newer (the bundle's deployment target is 11.0). The bundled
  Quick Look extension requires macOS 12 or newer.
- Xcode Command Line Tools (`xcode-select --install`) and Rust
- No Homebrew packages: the shell uses Apple's AppKit and WebKit frameworks,
  and the small Objective-C glue in `src/macos/shell.m` is compiled by
  `build.rs` with the system clang.

Built with Xcode 27 and Rust 1.94 on macOS 27.

### Windows

- Windows 10 or Windows 11 (64-bit)
- **Microsoft Edge WebView2 Runtime** — included with Windows 11 and most
  Windows 10 installs. If it is missing, the app says so at startup and the
  installer warns; get it from
  <https://go.microsoft.com/fwlink/p/?LinkId=2124703>.
- Rust and the **Visual Studio Build Tools** with the "Desktop development with
  C++" workload (for `link.exe` and `rc.exe`). No Windows SDK setup beyond the
  default installation is needed: the WebView2 loader is linked statically by
  the `webview2-com` crate.

Built with Rust 1.100 and WebView2 Runtime 158 on Windows 11.

There are no npm/pip dependencies. All web libraries and fonts are vendored in
`assets/vendor/`.

## Run

From the checkout (the launcher builds a release binary on first use and then
reuses it; set `MDVIEW_REBUILD=1` after changing the Rust sources). The same
launcher works on Linux and macOS:

```bash
./esp                      # welcome screen
./esp examples/demo.md     # Markdown feature tour
./esp examples/people.csv  # CSV table preview
./esp examples/sales.csv   # multi-column chart demo
./esp examples/todo.txt    # todo.txt task view
./esp examples/graph.dot   # Graphviz graph
./esp examples/pipeline.dot # clustered Graphviz pipeline
./esp examples/mermaid.md  # Mermaid diagram gallery
./esp examples/metrics.csv # chartable multi-series CSV
./esp examples/binary-sample.bin # binary hex and ASCII viewer
./esp examples/landing.html # HTML page with live preview
./esp --version
```

You can also build and run it directly with Cargo:

```bash
cargo run --release -- examples/demo.md
```

On Windows, run the same commands from PowerShell:

```powershell
cargo run --release -- examples\demo.md
cargo run --release -- examples\people.csv
.\install.cmd                      # build and install for the current user
```

On macOS, `MDVIEW_SMOKE=1 ./target/release/esp examples/demo.md` boots the
whole UI, prints a JSON summary of the loaded page and exits. It is useful as a
GUI smoke test on a build machine; `MDVIEW_SMOKE=close` and `MDVIEW_SMOKE=quit`
exercise the window-close and application-quit paths instead. On macOS,
`MDVIEW_SMOKE=new-window-key` (web shortcut path) and
`MDVIEW_SMOKE=new-window-command` (native menu command path) open a second
window, `MDVIEW_SMOKE=observe` prints the steady-state code-view colors, and
`MDVIEW_SMOKE=close-key` dispatches <kbd>Ctrl</kbd> <kbd>W</kbd> through the web
key handler.

On Windows the same smoke test works from PowerShell with a terminal build
(`cargo run`); a release build is a GUI subsystem executable, so build with
`cargo build` (debug) when you want the JSON on the console:

```powershell
$env:MDVIEW_SMOKE = "1"
cargo run -- examples\demo.md
```

`examples/demo.md` tours the Markdown rendering features;
`examples/people.csv` shows the CSV table and its settings panel. Open
`examples/sales.csv`, click **date**, Ctrl-click **online** and **in_store**,
then press **Chart** for a combined multi-series chart. `examples/todo.txt`
shows priorities, projects, contexts, due dates and completed tasks.
`examples/graph.dot` shows the Graphviz view and can be edited live.
`examples/pipeline.dot` adds clusters, a decision diamond and styled edge
labels. `examples/mermaid.md` is a gallery of flowchart, sequence, class,
state, Gantt and pie diagrams. `examples/metrics.csv` has three numeric series
for multi-column charts. `examples/binary-sample.bin` contains every byte value
from `0x00` to `0xFF` for the hex viewer and byte editor.
`examples/landing.html` is a small HTML/CSS/JS landing page for the app itself:
open it in split view to check relative stylesheets, images and the sandboxed
preview. It includes real app screenshots of the Mermaid, CSV, DOT, binary and
todo.txt samples. Its theme switch, preview-mode switch and feature filter are
CSS-only, so they keep working while preview scripts are blocked.

<details>
<summary>First launch / welcome screen</summary>

![Welcome screen](docs/welcome.png)

</details>

## Install

### Linux

```bash
./install.sh
esp ~/notes.md
```

The installer builds a release binary, installs it to `~/.local/bin/esp`,
copies the web assets to `~/.local/share/markdown-viewer/assets`, and adds a
desktop entry and icon. It does not need root. Use
`PREFIX=/some/prefix ./install.sh` to install elsewhere. The old `mdview`
launcher and desktop entry are removed from the same prefix.

To make ESP the default handler for Markdown and CSV files:

```bash
xdg-mime default esp.desktop text/markdown
xdg-mime default esp.desktop text/csv
xdg-mime default esp.desktop text/tab-separated-values
xdg-mime default esp.desktop text/vnd.graphviz
```

Remove it with `./uninstall.sh`.

### macOS

```bash
./install-macos.sh
open -a "ESP"
```

This builds the release binary and creates
`~/Applications/ESP.app` with the web assets, the app icon and a
generated `Info.plist`; it also links `~/bin/esp` and registers the bundle
with Launch Services. It does not need root. Use
`PREFIX=/Applications ./install-macos.sh` to install system-wide, or
`PREFIX=/some/prefix ./install-macos.sh` to install elsewhere.

The bundle declares Markdown, CSV, TSV, plain-text and `.todo` documents, as
well as `.dot` and `.gv`, so Finder's **Open With** works immediately. macOS
does not let an app force itself to be the default for a file type; use
Finder's **Get Info → Open With → Change All…** if you want that.

The installed app also carries the Quick Look extension. Open ESP once after
installing it to register the extension with macOS, then select a supported
file and press <kbd>Space</kbd>. See [Quick Look on macOS](#quick-look-on-macos)
for the supported formats and how to enable the extension.

Remove it with `./uninstall-macos.sh`.

### Windows

```powershell
.\install.cmd
```

or, without changing the PowerShell execution policy:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer builds the release binary, installs it and the web assets to
`%LOCALAPPDATA%\Programs\ESP`, adds an **ESP** Start Menu shortcut, and
registers ESP under **Open with** for Markdown, CSV, TSV, todo.txt and
Graphviz files. It does not need administrator rights. Use
`-Prefix "D:\Apps\ESP"` to install elsewhere, `-NoBuild` to reuse an existing
release binary, and `-SetDefault` to also become the default handler for those
file types.

Remove it with `.\uninstall.cmd`. Your documents and the WebView2 profile are
left untouched.

For a packaged installation that appears in **Settings → Apps**, install
`dist\ESP-<version>-windows-x64.msi`; it installs for the current user without
administrator rights and can repair or remove itself when run again. See
[Windows (.msi)](#windows-msi).

The installed app keeps its session, recent files and WebView2 profile under
`%LOCALAPPDATA%\ESP` (falling back to `%APPDATA%\ESP`, `%TEMP%\ESP` or an
`ESP-data` folder next to the executable if that location is not writable). Set
`MDVIEW_DATA_DIR` to a folder to make the installation portable (all state,
including the web view profile, then lives in that folder).

Running the release executable straight out of a sandboxed workspace can give
the process a low integrity level. Windows then blocks writes outside that
workspace, including `%LOCALAPPDATA%` and your documents, so ESP falls back to a
data folder next to the executable. Install it with `install.cmd` to run from a
normal folder with full access.

If the window opens but documents do not appear, check `mdview-startup.log`
next to the executable (or `%TEMP%\ESP-startup.log`); it records the chosen data
folder and any WebView2 error. `MDVIEW_DEBUG=1` also writes verbose shell
diagnostics to `<data folder>\mdview.log`.

## Package installers

### macOS (.dmg)

`dist/build.sh` builds the macOS disk image. It compiles the release binary,
stages `ESP.app` with the web assets, icon and embedded Quick Look extension,
ad-hoc signs the bundle, and wraps it in a compressed dmg. The extension is
signed separately with its own sandbox entitlements before the host app, so the
host is signed without `--deep`. The disk image lands in `dist/` and is ignored
by git; the build script is tracked.

```bash
./dist/build.sh                 # ESP-<version>-macos-<arch>.dmg
./dist/build.sh --universal     # arm64 + x86_64
./dist/build.sh --no-build      # reuse target/<triple>/release/esp
```

Use `--out DIR` to write the artifact elsewhere. Set `CODESIGN_IDENTITY` to a
Developer ID to sign for distribution, and `NOTARY_PROFILE` to a `notarytool`
keychain profile to notarize and staple the dmg. Without them the app is
ad-hoc signed, which is enough for local use but not for distribution.

### Ubuntu / Debian (.deb)

`dist/build-deb.sh` builds an installable Debian package. It compiles the
release binary, stages the web assets, desktop icon, launcher entry and
AppStream metadata under `/usr/share`, and writes
`esp_<version>_<arch>.deb` to `dist/` (ignored by git). After installation,
ESP appears with its name and icon in the application grid and software
centre. Runtime dependencies are computed from the build host with
`dpkg-shlibdeps` when `dpkg-dev` is installed, so build the package on the
Ubuntu/Debian release you want to support.

```bash
sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev
./dist/build-deb.sh                 # esp_<version>_<arch>.deb
./dist/build-deb.sh --no-build      # reuse target/release/esp
sudo apt install ./dist/esp_2.2.0_amd64.deb
```

Use `--out DIR` to write the artifact elsewhere. `DEB_MAINTAINER` and
`DEB_HOMEPAGE` override the generated package fields. Remove it with
`sudo apt remove esp`.

### Windows (.msi)

`dist/build-windows.ps1` builds `ESP-<version>-windows-x64.msi` into `dist/`
(ignored by git). No MSI authoring toolkit takes part: the builder in
`src/bin/mkmsi` writes the database through the Windows Installer API and packs
the payload into a cabinet itself.

The package installs ESP for the current user, without administrator rights,
and carries its own wizard:

- **Install:** shows the destination folder with a **Change…** button that opens
  a folder browser. `%LOCALAPPDATA%\Programs\ESP` is the default.
- **Already installed:** offers **Repair** and **Remove** instead, with a
  confirmation before anything is deleted.
- Windows Installer creates the files, the Start Menu shortcut and the "Open
  with" entries for Markdown, CSV/TSV, todo.txt and Graphviz files, and removes
  them again on uninstall, so the package needs no uninstaller of its own. It
  appears in **Settings → Apps** as a normal MSI product.

```powershell
.\dist\build-windows.ps1              # ESP-<version>-windows-x64.msi
.\dist\build-windows.ps1 -NoBuild     # reuse the existing binaries
.\dist\build-windows.ps1 -OutDir D:\drop
msiexec /i .\dist\ESP-2.2.0-windows-x64.msi     # installs, no elevation
msiexec /i .\dist\ESP-2.2.0-windows-x64.msi     # again: repair or remove
msiexec /x .\dist\ESP-2.2.0-windows-x64.msi     # removes it
msiexec /i .\dist\ESP-2.2.0-windows-x64.msi /qn # unattended
```

The package is per user because its summary marks it as requiring no elevation;
Windows Installer then installs into `%LOCALAPPDATA%` and writes `HKCU`
entries. Its cabinet is stored uncompressed, which keeps the build simple and
makes the package a little larger than a compressed one.

The MSI is unsigned, so SmartScreen warns about a download. Sign it with your
code-signing certificate before publishing:

```powershell
signtool sign /fd sha256 /tr http://timestamp.digicert.com /td sha256 `
    .\dist\ESP-2.2.0-windows-x64.msi
```

## Keyboard shortcuts

On macOS use <kbd>⌘</kbd> wherever <kbd>Ctrl</kbd> is listed; the in-app
shortcut sheet (<kbd>?</kbd>) and the menus show the platform's modifier
automatically. Fullscreen is <kbd>F11</kbd> on Linux and Windows, and
<kbd>F11</kbd> or <kbd>⌃</kbd><kbd>⌘</kbd><kbd>F</kbd> on macOS. On Windows the
window is title-less: drag the header to move it, double-click that area to
maximise, and use <kbd>Alt</kbd> <kbd>F4</kbd> to close it.

| Action | Shortcut |
| --- | --- |
| Open | <kbd>Ctrl</kbd> <kbd>O</kbd> |
| Save | <kbd>Ctrl</kbd> <kbd>S</kbd> |
| Save as | <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>S</kbd> |
| New document… (choose Markdown, Plain text, HTML, CSV, Todo.txt or DOT) | <kbd>Ctrl</kbd> <kbd>N</kbd> |
| New window with its own workspace | <kbd>⌘</kbd> <kbd>Shift</kbd> <kbd>N</kbd> on macOS, <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>N</kbd> on Linux and Windows |
| New file (untitled Markdown) | <kbd>Ctrl</kbd> <kbd>T</kbd> |
| Reload from disk | <kbd>Ctrl</kbd> <kbd>R</kbd> |
| Close document / close window | <kbd>Ctrl</kbd> <kbd>W</kbd> (closes the active document; when the last document closes, the welcome screen stays open. On the welcome screen it closes the window.) |
| Quit | <kbd>Ctrl</kbd> <kbd>Q</kbd> |
| Editor only | <kbd>Ctrl</kbd> <kbd>1</kbd> |
| Split view | <kbd>Ctrl</kbd> <kbd>2</kbd> |
| Preview only | <kbd>Ctrl</kbd> <kbd>3</kbd> |
| Light / dark theme | <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>D</kbd> |
| Fullscreen | <kbd>F11</kbd> |
| Zoom in / out / reset | <kbd>Ctrl</kbd> <kbd>+</kbd> / <kbd>−</kbd> / <kbd>0</kbd> |
| Find in the focused pane (raw text or preview) | <kbd>Ctrl</kbd> <kbd>F</kbd> |
| Bold / italic / link | <kbd>Ctrl</kbd> <kbd>B</kbd> / <kbd>I</kbd> / <kbd>K</kbd> |
| Undo / redo | <kbd>Ctrl</kbd> <kbd>Z</kbd> / <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>Z</kbd> |
| Shortcut help | <kbd>?</kbd> |

<kbd>Esc</kbd> closes the shortcut help and the media viewer. Inside the image /
diagram viewer, use the mouse wheel or <kbd>+</kbd> / <kbd>−</kbd> to zoom, drag
to pan, <kbd>0</kbd> to fit, <kbd>1</kbd> for actual size and <kbd>Esc</kbd> to
close. An explicit theme choice and the view mode are remembered between
launches.

## Markdown notes

- **Mermaid:** use a fenced block with the `mermaid` language. Diagrams are
  rendered in the preview and become inline SVG in HTML exports.
- **Math:** `$x^2$` and `$$…$$` work outside code. A `$` followed by a digit
  is treated as currency, so `$5 and $10` stays text; escape a literal dollar
  as `\$`.
- **Local links:** relative `.md`, `.markdown`, `.mdx`, `.txt`, `.csv`, `.tsv`
  and `.tab` links open in the app. Other links open with the system handler.
- **HTML:** inline HTML passes through and is sanitised with DOMPurify.
  Markdown.org's formatting tags work: `<u>`, `<mark>`, `<kbd>`, `<sub>`,
  `<sup>`, `<details>`/`<summary>`, `<img width>` and `align="center"`.
  A safe subset of inline `style` (colour, background colour, font weight/style/
  size/family, text decoration/alignment, vertical alignment, line height and
  letter spacing) is kept. Scripts, event handlers, `<style>` blocks and unsafe
  CSS values such as `url(...)` are removed.
- Front matter (`---` at the top of a file with `key: value` entries) is not
  rendered.

## Footnotes and voice notes

Footnotes follow text-viewer's document-comment model and can be exchanged
through its Markdown export format:

Select text in the editor or preview and use the **Add footnote** item in the
right-click menu to open the footnote editor with that quote already filled
in. The status bar's **Footnotes** panel offers the same command.

```markdown
# Footnotes

## Document name

File path: /path/to/document.md

_December 27, 2026, 09:58_

> selected text

Footnote text.
```

ESP exports a ZIP archive named `<document> - Footnotes.zip` containing:

- `Footnotes.md` — the portable, text-viewer-compatible Markdown above. Each
  document section also carries an `<!-- esp-document: {...} -->` comment and
  each footnote an `<!-- esp-footnote: {...} -->` comment with its stable id,
  occurrence, anchor context and audio metadata;
- `manifest.json` — per-document `name`, `fileName`, `path`, `pathSegments`,
  `contentHash` (SHA-256 of the saved file bytes, the same content hash used by
  text-viewer), `textHash` (SHA-256 of the current editor text), `size` and up to
  16 content-derived `keywords`, plus the document's footnotes;
- `audio/` — the voice recordings referenced by the footnotes.

Import uses the fingerprint in this order:

1. **SHA-256 content hash** — an exact match with the current saved file (or its
   editor text) wins even when the path and name changed completely;
2. **File name / stem** — exact normalized file name, then stem, then a partial
   name match;
3. **Partial path** — matching trailing directory segments and shared folder
   names;
4. **Keywords and size** — content-derived keywords present in the current
   document plus a close file size.

When several documents in the archive score ambiguously, ESP refuses to guess
and reports that none matches. The importer also accepts the Russian and
Chinese labels used by text-viewer's localized export, multi-line quotes, old
plain Markdown exports, and archives from the previous ESP version with a
`<name>.footnotes-audio/` sibling folder next to the Markdown file. Footnote
audio files use basenames inside the archive and are re-keyed to new local ids
on import.

Footnote text and audio are stored per document under
`Application Support/Markdown Viewer/footnotes` (or the platform's equivalent
state folder) and are separate from the document file itself. Recording uses
the web view's `MediaRecorder`; macOS asks for microphone permission the first
time a voice note is recorded.

## CSV notes

![CSV split view with the settings panel](docs/csv.png)

![Sorted CSV table with a numeric column chart](docs/csv-chart.png)

- `.csv`, `.tsv` and `.tab` files open in the same editor, split and preview
  modes as Markdown.
- The table is read-only; edit the raw text in the editor and the table updates
  live. Quoted fields, doubled quotes and multiline values are supported.
- The delimiter is auto-detected from the first rows and the extension. You can
  override it with comma, semicolon, tab, pipe or a custom separator.
- CSV settings are available from the **CSV settings** button in the status
  bar. Set the quote character, treat the first row as a header, trim fields,
  skip empty rows, show row numbers and wrap long cells. **Reset defaults**
  restores the initial configuration.
- Click a column header to sort it (ascending → descending → unsorted). Row
  numbers keep the original data-row numbers so sorted rows stay traceable.
- Column filters are hidden by default. Use the **Filters** button in the
  status bar to show or hide them, or select a column/cell and start typing to
  open the filter for that column. Plain text is matched case-insensitively and
  fuzzily; wrap a pattern in `/slashes/`, prefix it with `re:`, or use an
  anchored pattern such as `^Ada` or `99$` for a regular expression (regex is
  case-insensitive by default). On numeric and date columns, prefix the value
  with `>`, `>=`, `<`, `<=`, `!=` or `=` to compare instead of searching (for
  example `>= 100` or `< 2026-01-05`). Filters on different columns combine with
  AND, and **Clear filters** removes them all (press <kbd>Esc</kbd> in a box to
  clear just that column). The footer and a summary bar show how many rows
  match, and charts plot only the filtered rows.
- Date filters understand ISO dates (with optional time and timezone), month-name
  dates such as `Jan 5, 2026` or `5 Jan 2026`, and `DD/MM/YYYY` /
  `MM/DD/YYYY` forms; ambiguous numeric dates follow the system locale.
- Selected columns are highlighted. Ctrl-click (or ⌘-click) additional headers
  to combine columns into one chart; the **Chart** button in the status bar
  appears when the selection can be charted.
- One column opens a line chart for numeric data or a frequency bar chart for
  categories. Several columns open a combined multi-series line chart with an
  X-axis selector and a colour legend. The chart uses the current table order,
  so sort by a date column first for a chronological axis.
- Move the pointer over a chart for a crosshair and an exact tooltip with the
  row/X value and each series value. Frequency bars show count and share.
- Numeric series share one Y scale; choose columns with the same unit (for
  example revenue and cost, not revenue and unit count).
- Ragged rows are padded with empty cells and reported. The footer shows the
  row/column counts and the active delimiter.
- Large tables are capped at 2,000 data rows and 200 columns for responsiveness;
  the full file remains editable and saveable.

## How it works

```
src/
  main.rs          CLI, asset discovery, per-platform entry point
  files.rs         decoding, atomic writes, line endings, URI helpers (shared)
  i18n.rs          native menu and dialog strings for English, Russian and Chinese
  session.rs       workspace session store: open documents, folders, active document (shared)
  footnotes.rs     per-document footnotes, voice recordings and Markdown exchange (shared)
  exporter.rs      self-contained HTML export (shared)
  window.rs        Linux shell: GTK window, workspace, dialogs, bridge
  theme.rs         Linux: flat header-bar colours for light and dark themes
  desktop/
    app.rs         macOS + Windows: workspace, documents, save pipeline, bridge, export
    mod.rs         the shared document model entry point
  macos/
    shell.m        macOS shell: AppKit window, WKWebView host, menu bar, panels
    shell.h        the C interface between shell.m and Rust
    quicklook/
      ESPQuickLook.m        Quick Look preview controller, WKWebView and scheme handler
      Info.plist.in         extension metadata and supported content types
      ESPQuickLook.entitlements  sandbox entitlements for the extension
      quicklook.html/.js/.css    standalone Quick Look renderer
    mod.rs         Rust callbacks from shell.m and thread-local app state
    backend.rs     C bindings to shell.m
    recents.rs     recent documents (Application Support store)
  windows/
    shell.rs       Windows shell: Win32 window, WebView2 controllers, DWM, drag
    backend.rs     the shared model's calls into the Windows shell
    dialogs.rs     IFileOpenDialog / IFileSaveDialog / TaskDialog
    watch.rs       ReadDirectoryChangesW file watchers
    recents.rs     recent documents (%APPDATA%\ESP)
    mod.rs         Rust callbacks from the shell and thread-local app state
  bin/
    mkmsi/
      main.rs            builds the .msi package (build tool)
      msi.rs             MSI database authoring through the installer API
      package.rs         the package tables: files, registry, sequences
      ui.rs              the wizard dialogs: install folder, repair, remove
      cab.rs             the cabinet that carries the MSI payload
assets/
  index.html       UI shell (including the Windows header and window controls)
  styles.css       themes, typography and the Windows chrome
  app.js           editor, Markdown preview, CSV/todo.txt viewers and settings
  i18n.js          runtime localization: system locale, Settings choice and DOM translation
  i18n-ru.js       Russian UI catalog and dynamic-message patterns
  i18n-zh.js       Chinese UI catalog and dynamic-message patterns
  export.css       export-only layout overrides
  icon.svg         Ubuntu/Linux application artwork
  icon.icns        macOS bundle icon (Dock/Finder)
  icon-1024.png    macOS icon at 1024×1024
  icon-windows-1024.png  Windows 11 icon source at 1024×1024
  icon.ico         Windows icon (exe, taskbar, Alt-Tab)
  windows/
    app.rc         icon + manifest resources compiled by build.rs
    app.manifest   common controls v6, per-monitor DPI, long paths
  vendor/          marked, DOMPurify, Mermaid, Graphviz/Viz.js, Vis.js, KaTeX, CodeMirror,
                   highlight.js, PDF.js, JSZip and tree-sitter WASM grammars
examples/
  demo.md          Markdown feature tour
  people.csv       CSV table demo
  sales.csv        multi-column chart demo
  todo.txt         todo.txt task view demo
  graph.dot        Graphviz graph with a light embedded palette
  graph-dark.dot   Graphviz graph with a dark embedded palette
  graph-plain.dot  Graphviz graph that follows the app theme
  pipeline.dot     clustered Graphviz pipeline with styled nodes
  mermaid.md       Mermaid flowchart, sequence, class, state, Gantt and pie
  metrics.csv      CSV demo with three numeric chart series
  binary-sample.bin  every byte value from 0x00 to 0xFF for the hex viewer
  landing.html     HTML/CSS/JS landing page sample for the live preview
  landing.css      styles used by landing.html
  landing.js       small progressive-enhancement script
  screenshots/     real app captures used by landing.html
tools/
  make-macos-icon.py  regenerates the macOS Dock icon (Pillow)
  make-windows-icon.py regenerates the Windows 11 icon and assets/icon.ico (Pillow)
  make-i18n.py        regenerates assets/i18n-ru.js and assets/i18n-zh.js
  screenshot.ps1      captures the app window for UI checks
  click.ps1           clicks/drags inside the app window for UI checks
install.ps1 / install.cmd         Windows installer (per user, no admin)
uninstall.ps1 / uninstall.cmd     Windows uninstaller
dist/
  build.sh          macOS .dmg builder (run on macOS)
  macos-quicklook.sh  builds, stages and signs the embedded Quick Look extension
  build-deb.sh      Debian .deb builder (run on Ubuntu/Debian)
  build-windows.ps1 Windows .msi builder (run on Windows)
```

The three shells are independent but share the same web UI and the same
file/export helpers. Linux lives in `src/window.rs` and `src/theme.rs`; macOS
and Windows share the document model in `src/desktop/app.rs` and differ only in
their native shell (`src/macos/shell.m` for AppKit, `src/windows/shell.rs` for
Win32/WebView2). All shells expose the same `window.mdtool` JavaScript API and
receive the same bridge messages, so `assets/app.js` is platform-neutral — it
reads a `platform` hint from `init()` to show <kbd>⌘</kbd> instead of
<kbd>Ctrl</kbd> and to draw the Windows header and window controls.

On macOS the web view fills the whole window and the flat header occupies the
title area under the native traffic lights. The header begins with the surface
colour and fades to clear, so the document starts below the controls but scrolls
behind it. `init()` and `setTopInset` tell the web UI how much chrome to reserve
at the top of each scroll pane. On Linux each document keeps a native
WebKitWebView for its editor and preview, while the same web header, workspace
sidebar, dialogs and bridge protocol are used by it.

Windows works the same way, except that the chrome is HTML: the Win32 window is
title-less (a thin native resize border, no caption) with one WebView2
controller per window, and the page draws the header and window controls.
Empty header space is a native drag region, and the resize border is
handled by `DefWindowProc`, so Snap, maximise and resize behave like any other
window. Native `IFileOpenDialog`/`IFileSaveDialog` panels, themed task dialogs,
system light/dark mode, per-monitor DPI and `ReadDirectoryChangesW` file
watching are provided by `src/windows/`.

Rust owns files, paths, native dialogs and the window. JavaScript owns the
editor text and rendering. They communicate through WebKit's script message
handler (`window.webkit.messageHandlers.bridge`) on macOS and Linux, and
through WebView2's `window.chrome.webview.postMessage` on Windows, plus a small
`window.mdtool` API for receiving documents and commands. No local HTTP server
is used; the UI is loaded over `file://`. Both macOS and Windows grant the web
view access to local files so relative images work; navigation away from the UI
shell is intercepted and handed back to Rust.

The interface language is chosen in **Settings** (or follows the system locale
by default). `assets/i18n.js` translates the UI chrome at runtime, while
document text and file names are excluded. The page sends `set-ui-language` to
the shell so native menus and dialogs use the same language; the native strings
live in `src/i18n.rs` (and the Objective-C menu bridge on macOS).

Heavy libraries are loaded lazily: Mermaid, KaTeX and highlight.js are only
fetched when a document needs them. Mermaid output is cached by source and
theme so typing elsewhere in a diagram-heavy document stays responsive.
Rendering is debounced, and the preview is skipped entirely in editor-only
mode. CSV rendering is a small built-in RFC-4180-style parser; it needs no
third-party library and uses the same document, save and undo pipeline.
PDF.js, JSZip and the tree-sitter runtime are also loaded on demand. Code
navigation loads only the WASM grammar for the current language, and grammar
and parsed-file caches keep repeated definition lookups cheap.

## Limitations

- Supported platforms are Linux (GTK 3 + WebKit2GTK), macOS 11+
  (AppKit + WKWebView) and Windows 10/11 (Win32 + WebView2).
- On Linux the native Wayland backend is preferred when available. The window
  size is restored between launches, but window placement is left to the
  compositor; set `GDK_BACKEND=x11` to use XWayland instead.
- All platforms show one document at a time in the unified workspace; opening
  files does not create tabs, and there is no tab detaching.
- On Windows the window is title-less and the chrome is drawn by the page, so
  there is no native menu bar or window menu; everything is reachable from the
  header buttons and keyboard shortcuts. The Snap Layouts flyout does not
  appear when hovering the custom maximise button (`Win` + arrow keys and
  double-click still snap and maximise). There is no jump list or MICA.
- On macOS the commands live in the standard menu bar instead of an in-window
  hamburger menu, the window is title-less and the document name appears in the
  sidebar (the window title is still set for Mission Control and the Dock), and
  recent documents are stored in the
  legacy `~/Library/Application Support/Markdown Viewer/recents.json` store
  rather than in the desktop's recent-files list. The legacy folder name is
  kept so existing recents and the last session survive the rename.
- macOS applies App Transport Security to the web view. The installed bundle
  declares the exceptions needed for `http` images; when running straight from
  a checkout, remote images should use `https`.
- No in-app replace yet. The raw-text editor and the Markdown preview each have
  a floating find bar with exact and fuzzy matching; the editor bar also accepts
  regular expressions (`/pattern/flags`, `re:pattern`, or the `.*` toggle).
  <kbd>Ctrl</kbd> <kbd>F</kbd> follows the focused pane in split view.
- Export is HTML; there is no PDF/print pipeline. PDF, EPUB and CBZ viewing is
  read-only: there is no annotation editor, OCR for scanned PDFs, EPUB DRM
  support or EPUB reflow settings. Password-protected PDFs are not supported.
- PDF/EPUB/CBZ viewers load files up to 512 MB and CBZ archives up to 2,000
  pages. Code navigation skips files over 700 KB and limits project-wide scans
  to 180 candidate files; cross-file resolution follows static imports and
  declarations, not runtime values, macros or external libraries.
- Ambiguous source extensions use one default and can be changed from the
  syntax menu: `.m` opens as Objective-C (choose MATLAB for MATLAB/Octave
  code), `.asm` opens as x86 assembly and `.s` as ARM assembly.
- Quick Look previews are static: they do not have editing, CSV charts and
  filters, code navigation, footnotes, zoom controls or the EPUB table of
  contents. The extension requires macOS 12 and handles the supported Markdown,
  TypeScript, TSV, EPUB, CBZ, Graphviz and source-code types listed under
  [Quick Look on macOS](#quick-look-on-macos); CSV, plain text and shared
  extensions keep their system previews. A relative Markdown image can be
  unavailable inside Quick Look's sandbox and is then replaced by an
  `[image: alt]` placeholder.
- Remote images are loaded by the web view and remain remote in exports.
- Very large documents are still re-rendered after edits (debounced), so
  multi-megabyte files may feel heavier than small notes.
- CSV previews are limited to 2,000 data rows / 200 columns; the raw file is
  not truncated. CSV cells are not edited in place — use the text editor.
- Charts plot up to 1,000 numeric values; category charts show the top
  categories and group the rest as “Other”. Multi-series charts share one Y
  scale, so compare series with compatible units.
- CSV settings are shared by all CSV documents in the current profile.
- Files are decoded as UTF-8 (with BOM support); other encodings are opened
  with replacement characters and saved as UTF-8.

## Third-party components

See [THIRD_PARTY.md](THIRD_PARTY.md). Upstream license texts are included under
`assets/vendor/licenses/`.

## License

MIT — see [LICENSE](LICENSE).
