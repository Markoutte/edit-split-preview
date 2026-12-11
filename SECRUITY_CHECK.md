# Security Audit — ESP (markdown-viewer)

**Date:** 2026-12-11
**Scope:** `src/` (Rust native shells + shared document model) and `assets/` (renderer/editor frontend and vendored libraries).
**Audited version:** 2.2.0 (Cargo.toml).

---

## 1. Summary

The application is a native Markdown/CSV/todo.txt/DOT reader that renders documents inside an
embedded browser engine — WebKit2GTK on Linux, WKWebView on macOS, WebView2 on Windows. The
rendered document is **untrusted content**, so the key question is whether a malicious file can
read other files on the machine, execute code, or phone home.

The stated policy is:

1. **No files must be loaded from the local machine** (by the preview).
2. External links may be downloaded when previewing Markdown.
3. Everything else must be local only (no CDN / remote code).

**Verdict:** Policy item 3 (offline renderer) and item 2 (external links allowed) are satisfied.
Policy item 1 is **violated** — the preview is explicitly given local filesystem read access on
every platform, and there are additional paths that read arbitrary local files. The sanitization
pipeline itself is solid (DOMPurify + KaTeX `trust:false` + Mermaid `strict`), which bounds how far
the read access can be exploited, but the read access remains and is the central finding.

---

## 2. Findings

### 2.1 [CRITICAL] Preview can load arbitrary files from the local machine

**Violates policy item 1.**

The rendered document lives in an embedded browser with filesystem read access, and the
`<base>` element is pointed at the document's own directory so that relative resource URLs
resolve against the local filesystem.

- **Linux** — `src/window.rs:626`
  ```rust
  settings.set_allow_file_access_from_file_urls(true);
  ```
  A `file://` page may load other `file://` subresources.
- **macOS** — `src/macos/shell.m:449-453`
  ```objc
  // Documents may reference images and files next to them, so the UI needs
  // read access to the whole filesystem. ...
  NSURL *readRoot = [NSURL fileURLWithPath:@"/" isDirectory:YES];
  [self.webView loadFileURL:url allowingReadAccessToURL:readRoot];
  ```
  Read access is granted to the **entire filesystem** (`/`).
- **Base URL** — `src/window.rs:1610-1621` / `src/desktop/app.rs:544-555` set
  `baseHref = files::dir_uri(path)`, and `assets/app.js:7839-7840` applies it:
  ```js
  state.baseHref = data.baseHref || state.cwdHref || '';
  dom.base.href = state.baseHref;
  ```

**Impact.** A crafted Markdown file can make the renderer load arbitrary local files, e.g.

```markdown
![x](../../../../.ssh/id_rsa)
![x](file:///etc/passwd)
![x](/home/user/secret.png)
```

The file bytes are read into the rendering engine. DOMPurify strips `<script>`/event handlers,
so there is no direct `fetch()`-style exfiltration channel, but this still enables:

- local file *reading* and file-existence probing;
- display of arbitrary local **images** through the built-in lightbox viewer
  (`assets/app.js:6125-6129` → `openViewer`), and
- a stepping stone for any future file-parsing bug in the engine.

This is the exact behavior policy item 1 forbids.

---

### 2.2 [HIGH] Arbitrary local file read during HTML export

`src/exporter.rs:64-104` (`embed_image`) reads any local path referenced by an `<img src>`
in the sanitized preview and embeds it **base64** into the exported HTML (up to 8 MB):

```rust
let path: PathBuf = if src.starts_with("file://") {
    match crate::files::uri_to_path(src) { ... }
} else {
    if src.contains("://") { return src.to_string(); }
    let candidate = PathBuf::from(decoded);
    if candidate.is_absolute() { candidate } else { base_dir.join(candidate) }
};
...
let encoded = base64::engine::general_purpose::STANDARD.encode(data);
format!("data:{mime};base64,{encoded}")
```

`base_dir` is the document's directory (`build_export`, `src/exporter.rs:124-131`), so relative
`src` values traverse via `..`. Both absolute paths and `file://` URIs are read directly.

**Impact.** A malicious Markdown file that references a local file as an image will, when the user
exports to HTML, cause that local file's contents to be **base64-embedded into the exported file**:

```markdown
<img src="/home/user/.aws/credentials">
```

This is a concrete local-file-disclosure (exfiltration) path — the contents leave the machine the
moment the user shares the exported HTML. There is no confirmation or allow-list; any readable file
under 8 MB qualifies.

---

### 2.3 [MEDIUM] Clicking a link to a local file opens it, with no confirmation

`assets/app.js:6072-6091` handles preview link clicks. For `file:` URLs it routes to the native
side, which for non-supported files launches the system default handler:

- Linux: `src/window.rs:3089-3098` (`gio::AppInfo::launch_default_for_uri`).
- Windows: `src/windows/shell.rs:1340-1352` (`ShellExecuteW ... "open"`).
- macOS/Windows shared: `src/desktop/app.rs:574-589` + `1478-1483` (`open_external`).

```markdown
[click me](file:///home/user/.ssh/id_rsa)
```

**Impact.** A single user click on an innocuous-looking link opens a local file in its default
application (text editor, PDF viewer, etc.). Requires social engineering, but there is no warning
or confirmation step. Combined with the full read access in 2.1, this is the easiest way for a
malicious document to actually *display* a local file to the user.

---

### 2.4 [MEDIUM] No Content Security Policy

There is no `<meta http-equiv="Content-Security-Policy">` in `assets/index.html` (head, lines 1-22)
and no CSP header is injected by any of the three native shells.

**Impact.** The entire renderer runs without a CSP. A CSP that restricts `img-src`, `script-src`,
`connect-src` and (critically) `file:`/`filesystem:` sources would independently contain findings
2.1–2.3. Its absence makes the sanitizer the *only* line of defense. This is the highest-value,
lowest-effort hardening available.

---

### 2.5 [MEDIUM] Mermaid SVG is injected without a DOMPurify pass

Mermaid output is written straight into the DOM (`assets/app.js:3922, 3935`):

```js
host.innerHTML = uniquifyMermaidSvg(mermaidCache.get(key));
...
host.innerHTML = svg;
```

It relies **only** on Mermaid's own `securityLevel: 'strict'` (`assets/app.js:551-566`). By contrast,
Graphviz/DOT output *is* run through DOMPurify (`assets/app.js:4998`), so the team already follows
the safer pattern elsewhere.

**Impact.** Mermaid has a history of XSS CVEs. If a bypass of `securityLevel: 'strict'` is ever
found, it yields script execution in the page context — which, combined with 2.1, turns "local file
read" into "local file read *and exfiltrate*". Recommendation: sanitize Mermaid SVG with DOMPurify
(the same `DOT_SANITIZE_CONFIG` profile) before `innerHTML`.

---

### 2.6 [LOW] Page JavaScript may access the clipboard (Linux)

`src/window.rs:631`

```rust
settings.set_javascript_can_access_clipboard(true);
```

**Impact.** The page (and any code that ever runs in it) can read/write the clipboard without
user gesture. Currently the sanitizer prevents injected script, so risk is latent, but this widens
the blast radius of any future XSS.

---

### 2.7 [LOW] External requests from the preview are unconfirmed (tracking / IP disclosure)

Preview images and remote links are fetched directly (`<img src="https://…">`), which is allowed by
policy item 2. However there is no prompt or opt-out, so a malicious document can:

- embed a tracking pixel to learn that the user opened it, plus their IP and User-Agent;
- probe internal/remote endpoints (SSRF-style) if the machine can reach them.

This is inherent to the "allow external downloads" decision, but worth calling out: consider
requiring an explicit "load remote content" opt-in for maximum safety.

---

### 2.8 [LOW] Linux `open-path` bridge does not re-validate the file type

`src/window.rs:3177-3189` routes `open-path` straight to `open_path`/`open_project_path`, and
`open_document` (`src/window.rs:1790-1838`) only checks `is_file()`, not `is_supported()`.

The shared desktop model (`src/desktop/app.rs:574-589`) *does* re-check `is_supported()`, so macOS
and Windows are tighter here. The JS gate in `assets/app.js:6085` (extension regex) is the real
protection on Linux.

**Impact.** Defense-in-depth only — if the JS gate were ever bypassed, any local file could be
opened as a document. Recommend mirroring the desktop `is_supported()` check in the Linux handler.

---

## 3. What is done well

- **Markdown HTML is sanitized** — `assets/app.js:5138` passes `marked.parse()` output through
  `DOMPurify.sanitize(html, SANITIZE_CONFIG)`. The config (`3681-3687`) forbids `script`, `style`,
  `iframe`, `object`, `embed`, `base`, `meta`, `link`, `form`, and the `style` attribute, and
  DOMPurify strips `on*` event handlers.
- **KaTeX runs with `trust: false`** (`assets/app.js:3882-3888`), disabling `\href`/`\includegraphics`
  and similar TeX-based file/script vectors.
- **Mermaid runs in `securityLevel: 'strict'`** (`assets/app.js:557`).
- **Graphviz output is DOMPurify-sanitized** (`assets/app.js:4027-4030, 4998`).
- **Fully offline renderer** — every library is vendored under `assets/vendor/` and loaded from
  `ASSET_BASE` (a local `file://` URL), not a CDN. Policy item 3 is satisfied.
- **Navigation is intercepted** — top-level navigation away from the UI shell is cancelled and
  routed to `open_uri`/`open_external` on all three platforms (Linux `src/window.rs:838-913`;
  macOS `src/macos/shell.m:535-558`; Windows `src/windows/shell.rs:672-699`).
- **DevTools/remote debugging is opt-in** behind `MDVIEW_DEBUG`.

---

## 4. Recommendations (priority order)

1. **Stop granting the preview whole-filesystem read access.** Restrict `loadFileURL:allowingReadAccessToURL:`
   to the document's own directory (macOS), drop `set_allow_file_access_from_file_urls(true)`
   (Linux), and resolve local images through an explicit allow-list (e.g., only the document's own
   directory) instead of a `file://` `<base>`. This is the core fix for 2.1.
2. **Constrain `embed_image` in `exporter.rs`** — only embed images that live inside the document's
   directory (reject absolute paths, `file://`, and any `..` that escapes it), or prompt before
   embedding local files. Fixes 2.2.
3. **Add a Content Security Policy.** At minimum `script-src 'self'; object-src 'none'; base-uri 'none';`
   plus an `img-src` that excludes `file:`. Fixes 2.4 and backstops 2.1–2.3.
4. **Sanitize Mermaid SVG with DOMPurify** before `innerHTML` (reuse `DOT_SANITIZE_CONFIG`). Fixes 2.5.
5. **Confirm (or block by default) opening `file:` links** from the preview, and add a prompt for
   remote-content loading. Mitigates 2.3 and 2.7.
6. **Re-validate file type in the Linux `open-path` bridge** (parity with the desktop model). Fixes 2.8.
7. Consider disabling `javascript_can_access_clipboard` unless a feature requires it. Fixes 2.6.

---

## 5. Files reviewed

- `src/main.rs`, `src/files.rs`, `src/window.rs`, `src/session.rs`, `src/exporter.rs`
- `src/desktop/app.rs`
- `src/macos/mod.rs`, `src/macos/shell.m`
- `src/windows/backend.rs`, `src/windows/shell.rs`
- `assets/index.html`, `assets/app.js`
- `Cargo.toml`, `build.rs`
