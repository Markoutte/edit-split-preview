//! Small file helpers shared by the window and the exporter.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use base64::Engine as _;

#[cfg(target_os = "linux")]
use gtk::gio;
#[cfg(target_os = "linux")]
use gtk::gio::prelude::*;

pub const MARKDOWN_EXTENSIONS: &[&str] = &[".md", ".markdown", ".mdown", ".mkd", ".mdx", ".txt"];
pub const CSV_EXTENSIONS: &[&str] = &[".csv", ".tsv", ".tab"];
/// Graphviz source files. `.dot` is the canonical extension; `.gv` is the other
/// common one.
pub const DOT_EXTENSIONS: &[&str] = &[".dot", ".gv"];
/// HTML pages, previewed live in the split view.
pub const HTML_EXTENSIONS: &[&str] = &[".html", ".htm", ".xhtml"];
/// Todo.txt has no registered extension. The conventional names are `todo.txt`
/// (and its completed archive `done.txt`), plus the explicit `.todo.txt`,
/// `.todotxt` and `.todo` spellings used by other clients.
pub const TODO_EXTENSIONS: &[&str] = &[".todotxt", ".todo"];

pub fn is_markdownish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    MARKDOWN_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_csvish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    CSV_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_dotish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    DOT_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_todoish(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name == "todo.txt" || name == "done.txt" || name.ends_with(".todo.txt") {
        return true;
    }
    TODO_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_htmlish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    HTML_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_pdfish(path: &Path) -> bool {
    path.to_string_lossy().to_lowercase().ends_with(".pdf")
}

pub fn is_epubish(path: &Path) -> bool {
    path.to_string_lossy().to_lowercase().ends_with(".epub")
}

pub fn is_cbzish(path: &Path) -> bool {
    path.to_string_lossy().to_lowercase().ends_with(".cbz")
}

/// Read-only formats rendered by a dedicated viewer in the web UI.
pub fn is_document_viewer(path: &Path) -> bool {
    is_pdfish(path) || is_epubish(path) || is_cbzish(path)
}

/// Plain text documents. `todo.txt`/`done.txt` and `*.todo.txt` are handled by
/// `is_todoish` first, so they keep their dedicated task view.
pub fn is_textish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    name.ends_with(".txt")
}

/// Classify a file opened in the second editor next to an HTML page. CSS and
/// JavaScript are the intended companions; an HTML fragment is also useful.
pub fn companion_kind(path: &Path) -> &'static str {
    let name = path.to_string_lossy().to_lowercase();
    if [".css", ".scss", ".sass", ".less"]
        .iter()
        .any(|ext| name.ends_with(ext))
    {
        "css"
    } else if [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"]
        .iter()
        .any(|ext| name.ends_with(ext))
    {
        "js"
    } else if is_htmlish(path) || name.ends_with(".svelte") || name.ends_with(".vue") {
        "html"
    } else {
        "text"
    }
}

pub fn is_supported(path: &Path) -> bool {
    is_markdownish(path)
        || is_csvish(path)
        || is_todoish(path)
        || is_dotish(path)
        || is_htmlish(path)
        || is_document_viewer(path)
}

/// Markdown source files proper. `.txt` is deliberately excluded: plain-text
/// files use the text/code view instead of the rendered Markdown preview.
#[allow(dead_code)]
pub fn is_markdown_source(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    [".md", ".markdown", ".mdown", ".mkd", ".mdx"]
        .iter()
        .any(|ext| name.ends_with(ext))
}

/// How the shell should classify a path when opening it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OpenKind {
    /// Rich formats by extension; other files then use the text check.
    Auto,
    /// Force the plain code view.
    Code,
    /// Force the read-only hex view.
    Binary,
}

/// CodeMirror/highlight.js MIME names offered by the manual syntax-type menu.
pub const CODE_LANGUAGES: &[&str] = &[
    "text",
    "application/json",
    "text/javascript",
    "text/jsx",
    "application/typescript",
    "text/html",
    "application/xml",
    "text/css",
    "text/x-python",
    "text/x-rustsrc",
    "text/x-go",
    "text/x-csrc",
    "text/x-c++src",
    "text/x-objectivec",
    "text/x-csharp",
    "text/x-java",
    "text/x-kotlin",
    "text/x-scala",
    "text/x-swift",
    "application/x-httpd-php",
    "text/x-ruby",
    "text/x-perl",
    "text/x-lua",
    "text/x-sh",
    "text/x-powershell",
    "text/x-groovy",
    "text/x-sql",
    "text/x-dart",
    "text/x-elixir",
    "text/x-erlang",
    "text/x-haskell",
    "text/x-clojure",
    "text/x-fsharp",
    "text/x-ocaml",
    "text/x-julia",
    "text/x-rsrc",
    "text/x-matlab",
    "text/x-fortran",
    "text/x-delphi",
    "text/x-vbnet",
    "text/x-nim",
    "text/x-d",
    "text/x-x86asm",
    "text/x-armasm",
    "text/x-wasm",
    "text/x-yaml",
    "text/x-toml",
    "text/x-properties",
    "text/x-diff",
    "text/x-makefile",
    "text/x-cmake",
    "text/x-gradle",
    "text/x-dockerfile",
    "application/graphql",
    "text/x-protobuf",
    "text/x-nix",
];

pub fn is_known_language(value: &str) -> bool {
    CODE_LANGUAGES.contains(&value)
}

pub fn known_language(value: &str) -> &'static str {
    CODE_LANGUAGES
        .iter()
        .copied()
        .find(|candidate| *candidate == value)
        .unwrap_or("text")
}

/// CodeMirror MIME type for a source file, or `"text"` for plain text.
pub fn language_for(path: &Path) -> &'static str {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name == "dockerfile" || name.starts_with("dockerfile.") {
        return "text/x-dockerfile";
    }
    if name == "cmakelists.txt" {
        return "text/x-cmake";
    }
    if name == "makefile" || name == "gnumakefile" || name == "bsdmakefile" {
        return "text/x-makefile";
    }
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "js" | "mjs" | "cjs" | "javascript" | "jscript" => "text/javascript",
        "jsx" => "text/jsx",
        "ts" | "mts" | "cts" => "application/typescript",
        "tsx" => "application/typescript",
        "json" | "jsonc" | "json5" => "application/json",
        "html" | "htm" | "xhtml" | "svelte" | "vue" => "text/html",
        "xml" | "svg" | "xsd" | "xsl" | "xslt" | "plist" => "application/xml",
        "css" | "scss" | "sass" | "less" => "text/css",
        "py" | "pyw" | "pyi" | "cython" | "pyx" => "text/x-python",
        "rs" => "text/x-rustsrc",
        "go" => "text/x-go",
        "c" => "text/x-csrc",
        "h" => "text/x-csrc",
        "cc" | "cpp" | "cxx" | "c++" | "cp" | "hh" | "hpp" | "hxx" | "h++" | "hp" | "ipp" => {
            "text/x-c++src"
        }
        "m" | "mm" => "text/x-objectivec",
        "cs" => "text/x-csharp",
        "java" | "jav" => "text/x-java",
        "kt" | "kts" => "text/x-kotlin",
        "scala" | "sc" => "text/x-scala",
        "swift" => "text/x-swift",
        "php" | "phtml" | "php3" | "php4" | "php5" | "phps" | "ph3" | "ph4" => {
            "application/x-httpd-php"
        }
        "rb" | "rake" | "gemspec" | "rbw" => "text/x-ruby",
        "pl" | "pm" => "text/x-perl",
        "lua" => "text/x-lua",
        "sh" | "bash" | "zsh" | "fish" | "ksh" => "text/x-sh",
        "ps1" | "psm1" | "psd1" => "text/x-powershell",
        "groovy" | "gvy" | "gy" | "gsh" => "text/x-groovy",
        "sql" => "text/x-sql",
        "dart" => "text/x-dart",
        "ex" | "exs" => "text/x-elixir",
        "erl" | "hrl" | "escript" => "text/x-erlang",
        "hs" | "lhs" => "text/x-haskell",
        "clj" | "cljs" | "cljc" | "edn" => "text/x-clojure",
        "fs" | "fsx" | "fsi" => "text/x-fsharp",
        "ml" | "mli" => "text/x-ocaml",
        "jl" => "text/x-julia",
        "f" | "for" | "f77" | "f90" | "f95" | "f03" | "f08" => "text/x-fortran",
        "pas" | "dpr" | "dpk" | "lpr" => "text/x-delphi",
        "vb" | "vbhtml" => "text/x-vbnet",
        "nim" | "nimble" => "text/x-nim",
        "d" | "di" => "text/x-d",
        "asm" => "text/x-x86asm",
        "s" => "text/x-armasm",
        "wat" | "wast" => "text/x-wasm",
        "yml" | "yaml" => "text/x-yaml",
        "toml" => "text/x-toml",
        "ini" | "cfg" | "conf" | "properties" | "env" => "text/x-properties",
        "diff" | "patch" => "text/x-diff",
        "mk" | "mak" | "make" | "gmk" => "text/x-makefile",
        "cmake" => "text/x-cmake",
        "gradle" => "text/x-gradle",
        "dockerfile" => "text/x-dockerfile",
        "r" | "rmd" => "text/x-rsrc",
        "graphql" | "gql" => "application/graphql",
        "proto" => "text/x-protobuf",
        "nix" => "text/x-nix",
        "md" | "markdown" | "mdown" | "mkd" | "mdx" => "text/markdown",
        ep if ep.is_empty() => "text",
        _ => "text",
    }
}

/// Extensions and file names that are usually readable text. The check is a
/// hint for the project tree; `is_probably_text_file` decides from content.
pub fn looks_like_text_name(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name == "dockerfile"
        || name.starts_with("dockerfile.")
        || matches!(
            name.as_str(),
            "makefile"
                | "gnumakefile"
                | "cmakelists.txt"
                | "readme"
                | "license"
                | "copying"
                | "changelog"
                | "authors"
                | "todo"
                | "makefile.am"
        )
    {
        return true;
    }
    if name.starts_with('.') {
        return true;
    }
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if extension.is_empty() {
        return true;
    }
    matches!(
        extension.as_str(),
        "md" | "markdown"
            | "mdown"
            | "mkd"
            | "mdx"
            | "txt"
            | "text"
            | "log"
            | "csv"
            | "tsv"
            | "tab"
            | "todo"
            | "todotxt"
            | "dot"
            | "gv"
            | "js"
            | "mjs"
            | "cjs"
            | "javascript"
            | "jscript"
            | "jsx"
            | "ts"
            | "tsx"
            | "mts"
            | "cts"
            | "json"
            | "jsonc"
            | "json5"
            | "html"
            | "htm"
            | "xhtml"
            | "svelte"
            | "vue"
            | "xml"
            | "svg"
            | "xsd"
            | "xsl"
            | "xslt"
            | "plist"
            | "css"
            | "scss"
            | "sass"
            | "less"
            | "py"
            | "pyw"
            | "pyi"
            | "pyx"
            | "cython"
            | "rs"
            | "go"
            | "c"
            | "h"
            | "cc"
            | "cp"
            | "cpp"
            | "cxx"
            | "c++"
            | "hpp"
            | "hh"
            | "hxx"
            | "h++"
            | "hp"
            | "ipp"
            | "m"
            | "mm"
            | "cs"
            | "java"
            | "jav"
            | "kt"
            | "kts"
            | "scala"
            | "sc"
            | "swift"
            | "php"
            | "phtml"
            | "php3"
            | "php4"
            | "php5"
            | "phps"
            | "ph3"
            | "ph4"
            | "rb"
            | "rake"
            | "gemspec"
            | "rbw"
            | "pl"
            | "pm"
            | "lua"
            | "sh"
            | "bash"
            | "zsh"
            | "fish"
            | "ksh"
            | "sql"
            | "yml"
            | "yaml"
            | "toml"
            | "ini"
            | "cfg"
            | "conf"
            | "properties"
            | "env"
            | "diff"
            | "patch"
            | "cmake"
            | "dockerfile"
            | "r"
            | "rmd"
            | "lock"
            | "sum"
            | "mod"
            | "astro"
            | "gradle"
            | "groovy"
            | "gvy"
            | "gy"
            | "gsh"
            | "sbt"
            | "tf"
            | "tfvars"
            | "hcl"
            | "proto"
            | "graphql"
            | "gql"
            | "ipynb"
            | "rego"
            | "nim"
            | "nimble"
            | "zig"
            | "dart"
            | "ex"
            | "exs"
            | "erl"
            | "hrl"
            | "escript"
            | "fs"
            | "fsx"
            | "fsi"
            | "clj"
            | "cljs"
            | "cljc"
            | "edn"
            | "elm"
            | "hx"
            | "hs"
            | "lhs"
            | "ml"
            | "mli"
            | "jl"
            | "f"
            | "for"
            | "f77"
            | "f90"
            | "f95"
            | "f03"
            | "f08"
            | "pas"
            | "dpr"
            | "dpk"
            | "lpr"
            | "vb"
            | "vbhtml"
            | "d"
            | "di"
            | "wat"
            | "wast"
            | "mk"
            | "mak"
            | "make"
            | "gmk"
            | "nix"
            | "ps1"
            | "psm1"
            | "psd1"
            | "bat"
            | "cmd"
            | "vbs"
            | "asm"
            | "s"
            | "tex"
            | "bib"
            | "org"
            | "rst"
            | "adoc"
            | "csproj"
            | "sln"
            | "xaml"
    )
}

/// A recognized still-image format. Raster formats are also opened in the hex
/// viewer, so the UI can switch between the rendered image and its bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageInfo {
    /// Short format name shown in the status bar, e.g. `PNG` or `SVG`.
    pub format: &'static str,
    pub mime: &'static str,
    /// True when the format is binary and therefore has a hex view.
    pub binary: bool,
}

/// Recognize an image from its extension. Content sniffing is deliberately not
/// used: a misnamed text file should keep its normal editor.
pub fn image_info(path: &Path) -> Option<ImageInfo> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let (format, mime, binary) = match extension.as_str() {
        "png" | "apng" => ("PNG", "image/png", true),
        "jpg" | "jpeg" | "jpe" | "jfif" => ("JPEG", "image/jpeg", true),
        "gif" => ("GIF", "image/gif", true),
        "webp" => ("WebP", "image/webp", true),
        "bmp" => ("BMP", "image/bmp", true),
        "ico" => ("ICO", "image/x-icon", true),
        "tif" | "tiff" => ("TIFF", "image/tiff", true),
        "avif" => ("AVIF", "image/avif", true),
        "heic" => ("HEIC", "image/heic", true),
        "heif" => ("HEIF", "image/heif", true),
        "svg" => ("SVG", "image/svg+xml", false),
        _ => return None,
    };
    Some(ImageInfo {
        format,
        mime,
        binary,
    })
}

/// Web bridge payload for the image preview. `version` busts the image cache
/// after saves and external reloads; `fileSize` supplies the status bar until
/// the image reports its natural dimensions.
pub fn image_payload(path: &Path) -> Option<serde_json::Value> {
    let info = image_info(path)?;
    let metadata = fs::metadata(path).ok();
    let file_size = metadata.as_ref().map(|meta| meta.len()).unwrap_or(0);
    let version = metadata
        .and_then(|meta| meta.modified().ok())
        .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_default();
    Some(serde_json::json!({
        "src": file_uri(path),
        "format": info.format,
        "mime": info.mime,
        "binary": info.binary,
        "fileSize": file_size,
        "version": version,
    }))
}

/// Cheap binary sniffing for files opened from the project tree.
/// Cheap metadata signature for noticing that a file changed on disk.
pub fn file_signature(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(format!("{}:{modified}", metadata.len()))
}

/// Largest file the built-in PDF/EPUB/CBZ viewers will load through the bridge.
pub const MAX_VIEWER_BYTES: u64 = 512 * 1024 * 1024;

/// Read a file for a read-only viewer and return its base64 payload and size.
pub fn read_base64_file(path: &Path, max_bytes: u64) -> Result<(String, u64), String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("The path is not a file".to_string());
    }
    let size = metadata.len();
    if size > max_bytes {
        return Err(format!(
            "The file is too large for the built-in viewer ({} MB limit)",
            max_bytes / (1024 * 1024)
        ));
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    Ok((
        base64::engine::general_purpose::STANDARD.encode(&bytes),
        bytes.len() as u64,
    ))
}

/// Read a UTF-8 source file for code navigation without going through base64.
/// The size limit protects the UI from accidentally loading a huge file while
/// resolving a definition.
pub fn read_text_file_limited(path: &Path, max_bytes: u64) -> Result<(String, u64), String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("The path is not a file".to_string());
    }
    let size = metadata.len();
    if size > max_bytes {
        return Err(format!(
            "The file is too large ({} KB limit)",
            max_bytes / 1024
        ));
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    let text = String::from_utf8(bytes).map_err(|_| "The file is not valid UTF-8".to_string())?;
    Ok((text, size))
}

/// Largest bundled web asset the code-navigation runtime will read. The
/// biggest tree-sitter grammar is a few megabytes.
pub const MAX_ASSET_BYTES: u64 = 32 * 1024 * 1024;

/// Read an asset shipped with the application. Only relative paths without a
/// parent-directory component are accepted.
pub fn read_asset_base64(
    assets: &Path,
    relative: &str,
    max_bytes: u64,
) -> Result<(String, u64), String> {
    let path = Path::new(relative);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err("Invalid asset path".to_string());
    }
    read_base64_file(&assets.join(path), max_bytes)
}

pub fn is_probably_text_file(path: &Path) -> bool {
    if !looks_like_text_name(path) {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut buffer = [0u8; 8192];
    let read = file.read(&mut buffer).unwrap_or(0);
    let data = &buffer[..read];
    if data.is_empty() {
        return true;
    }
    if data.starts_with(&[0xEF, 0xBB, 0xBF])
        || data.starts_with(&[0xFF, 0xFE])
        || data.starts_with(&[0xFE, 0xFF])
    {
        return true;
    }
    if data.len() >= 4 {
        let half = data.len() / 2;
        let even_zero = data.iter().step_by(2).filter(|&&byte| byte == 0).count();
        let odd_zero = data
            .iter()
            .skip(1)
            .step_by(2)
            .filter(|&&byte| byte == 0)
            .count();
        if odd_zero * 10 >= half * 8 && even_zero * 10 <= half {
            return true;
        }
        if even_zero * 10 >= half * 8 && odd_zero * 10 <= half {
            return true;
        }
    }
    if data.contains(&0) {
        return false;
    }
    let controls = data
        .iter()
        .filter(|&&byte| byte < 0x09 || (byte > 0x0D && byte < 0x20) || byte == 0x7F)
        .count();
    controls * 100 <= data.len() * 5
}

pub fn document_kind(path: Option<&Path>) -> &'static str {
    match path {
        Some(path) if is_todoish(path) => "todo",
        Some(path) if is_dotish(path) => "dot",
        Some(path) if is_csvish(path) => "csv",
        Some(path) if is_htmlish(path) => "html",
        Some(path) if is_pdfish(path) => "pdf",
        Some(path) if is_epubish(path) => "epub",
        Some(path) if is_cbzish(path) => "cbz",
        Some(path) if is_textish(path) => "text",
        _ => "markdown",
    }
}

/// Normalize a kind received from the web UI or a bridge message.
pub fn document_kind_from_wire(kind: Option<&str>) -> &'static str {
    match kind {
        Some("csv") => "csv",
        Some("todo") => "todo",
        Some("dot") => "dot",
        Some("html") => "html",
        Some("text") => "text",
        _ => "markdown",
    }
}

/// Suggested file name for an untitled document of this kind.
pub fn default_untitled_name(kind: &str) -> &'static str {
    match kind {
        "csv" => "Untitled.csv",
        "todo" => "Untitled.todo.txt",
        "dot" => "Untitled.dot",
        "html" => "Untitled.html",
        "text" => "Untitled.txt",
        _ => "Untitled.md",
    }
}

/// Extension used when a save dialog receives a name without one.
pub fn default_extension(kind: &str) -> &'static str {
    match kind {
        "csv" => "csv",
        "todo" => "todo.txt",
        "dot" => "dot",
        "html" => "html",
        "text" => "txt",
        _ => "md",
    }
}

/// Folder for temporary copies of new, not-yet-saved documents. Keeping these
/// files in the app's private state directory lets a draft survive closing the
/// window and be restored on the next launch.
pub fn drafts_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        return app_data_dir().map(|dir| dir.join("drafts"));
    }
    #[cfg(target_os = "macos")]
    {
        return Some(home_dir().join("Library/Application Support/Markdown Viewer/drafts"));
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let dir = if let Some(dir) = data_dir_override() {
            dir.join("drafts")
        } else if let Some(dir) =
            std::env::var_os("XDG_STATE_HOME").filter(|value| !value.is_empty())
        {
            PathBuf::from(dir).join("markdown-viewer/drafts")
        } else {
            home_dir().join(".local/state/markdown-viewer/drafts")
        };
        return Some(std::path::absolute(&dir).unwrap_or(dir));
    }
}

/// Whether `path` is an automatically managed draft file.
pub fn is_draft_path(path: &Path) -> bool {
    drafts_dir()
        .map(|dir| path.starts_with(dir))
        .unwrap_or(false)
}

/// Create an empty draft backing file for a new document.
///
/// Drafts deliberately have no file extension: the document type is app state
/// until the user saves the draft under a real name (the session remembers
/// `kind` for the draft). This keeps a draft from looking like a saved `.md`
/// or `.csv` file while its type can still be changed from the status bar.
pub fn create_draft(_kind: &str) -> Option<PathBuf> {
    let dir = drafts_dir()?;
    fs::create_dir_all(&dir).ok()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    for attempt in 0..1000u32 {
        let path = dir.join(draft_file_name(std::process::id(), stamp, attempt));
        if path.exists() {
            continue;
        }
        fs::write(&path, b"").ok()?;
        return Some(path);
    }
    None
}

fn draft_file_name(pid: u32, stamp: u128, attempt: u32) -> String {
    format!("draft-{pid}-{stamp}-{attempt}")
}

fn home_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        glib::home_dir()
    }
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .or_else(|| {
                let drive = std::env::var_os("HOMEDRIVE")?;
                let path = std::env::var_os("HOMEPATH")?;
                Some(PathBuf::from(drive).join(path))
            })
            .unwrap_or_default()
    }
    #[cfg(all(not(target_os = "linux"), not(windows)))]
    {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default()
    }
}

/// Writable per-user data directory used for the session, the recent list and
/// the WebView2 profile on Windows. `MDVIEW_DATA_DIR` overrides it, which makes
/// a portable install possible (point it at the folder next to the executable).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn data_dir_override() -> Option<PathBuf> {
    std::env::var_os("MDVIEW_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Pick the first writable data directory.
///
/// `%LOCALAPPDATA%` is the normal choice, but it can be unavailable (restricted
/// profiles, controlled folder access, or a low-integrity process started from
/// a sandboxed workspace). Falling back to roaming AppData, then the temp
/// folder, then a folder beside the executable keeps the app usable instead of
/// failing later with an opaque WebView2 error.
#[cfg(windows)]
pub fn app_data_dir() -> Option<PathBuf> {
    static RESOLVED: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    RESOLVED.get_or_init(resolve_app_data_dir).clone()
}

#[cfg(windows)]
fn resolve_app_data_dir() -> Option<PathBuf> {
    let preferred = std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map(|value| PathBuf::from(value).join("ESP"));

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = data_dir_override() {
        candidates.push(dir);
    }
    if let Some(dir) = &preferred {
        candidates.push(dir.clone());
    }
    if let Some(value) = std::env::var_os("APPDATA").filter(|value| !value.is_empty()) {
        candidates.push(PathBuf::from(value).join("ESP"));
    }
    candidates.push(std::env::temp_dir().join("ESP"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("ESP-data"));
        }
    }

    for dir in candidates {
        if directory_is_writable(&dir) {
            if preferred.as_deref() != Some(dir.as_path()) {
                crate::windows::shell::startup_log(&format!(
                    "using data folder {} (default location unavailable)",
                    dir.display()
                ));
            }
            return Some(dir);
        }
    }
    crate::windows::shell::startup_log("no writable data folder found");
    None
}

#[cfg(windows)]
fn directory_is_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".mdview-write-{}", std::process::id()));
    let ok = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe)
        .is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// Windows returns `\\?\` verbatim paths from `canonicalize` and sometimes from
/// `absolute`. Strip the prefix so file URIs, titles and the session store show
/// ordinary paths.
#[cfg(windows)]
fn strip_verbatim(value: &str) -> String {
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = value.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        value.to_string()
    }
}

pub fn normalize_path(value: &str) -> PathBuf {
    let expanded = if value == "~" {
        home_dir()
    } else if let Some(rest) = value.strip_prefix("~/") {
        home_dir().join(rest)
    } else {
        PathBuf::from(value)
    };
    let absolute = std::path::absolute(&expanded).unwrap_or(expanded);
    #[cfg(windows)]
    {
        return PathBuf::from(strip_verbatim(&absolute.to_string_lossy()));
    }
    #[cfg(not(windows))]
    {
        absolute
    }
}

fn decode_bytes(data: &[u8]) -> (String, bool) {
    if data.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (String::from_utf8_lossy(&data[3..]).into_owned(), false);
    }
    if data.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = data[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        return (String::from_utf16_lossy(&units), false);
    }
    if data.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = data[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_be_bytes(*pair))
            .collect();
        return (String::from_utf16_lossy(&units), false);
    }
    match String::from_utf8(data.to_vec()) {
        Ok(text) => (text, false),
        Err(_) => (String::from_utf8_lossy(data).into_owned(), true),
    }
}

pub fn read_text(path: &Path) -> io::Result<(String, bool)> {
    let data = fs::read(path)?;
    Ok(decode_bytes(&data))
}

/// Decode text and report the encoding so a code document can be saved back
/// unchanged. Unknown high bytes fall back to Latin-1 instead of replacement
/// characters, which keeps such files lossless when they are written again.
pub fn read_text_with_encoding(path: &Path) -> io::Result<(String, &'static str)> {
    let data = fs::read(path)?;
    Ok(decode_text(&data))
}

fn utf16_without_bom(data: &[u8]) -> Option<&'static str> {
    if data.len() < 4 || data.len() % 2 != 0 {
        return None;
    }
    let half = data.len() / 2;
    let even_zero = data.iter().step_by(2).filter(|&&byte| byte == 0).count();
    let odd_zero = data
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|&&byte| byte == 0)
        .count();
    if odd_zero * 10 >= half * 8 && even_zero * 10 <= half {
        Some("utf-16le")
    } else if even_zero * 10 >= half * 8 && odd_zero * 10 <= half {
        Some("utf-16be")
    } else {
        None
    }
}

pub fn decode_text(data: &[u8]) -> (String, &'static str) {
    if data.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (
            String::from_utf8_lossy(&data[3..]).into_owned(),
            "utf-8-bom",
        );
    }
    if data.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = data[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        return (String::from_utf16_lossy(&units), "utf-16le");
    }
    if data.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = data[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_be_bytes(*pair))
            .collect();
        return (String::from_utf16_lossy(&units), "utf-16be");
    }
    if let Some(encoding) = utf16_without_bom(data) {
        let units: Vec<u16> = data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                if encoding == "utf-16le" {
                    u16::from_le_bytes(*pair)
                } else {
                    u16::from_be_bytes(*pair)
                }
            })
            .collect();
        return (String::from_utf16_lossy(&units), encoding);
    }
    match String::from_utf8(data.to_vec()) {
        Ok(text) => (text, "utf-8"),
        Err(_) => (
            data.iter().map(|&byte| byte as char).collect::<String>(),
            "latin1",
        ),
    }
}

/// Encode text in one of the encodings offered by the code view.
pub fn encode_text(text: &str, encoding: &str) -> Vec<u8> {
    match encoding {
        "utf-8-bom" => {
            let mut out = vec![0xEF, 0xBB, 0xBF];
            out.extend_from_slice(text.as_bytes());
            out
        }
        "utf-16le" => {
            let mut out = vec![0xFF, 0xFE];
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        "utf-16be" => {
            let mut out = vec![0xFE, 0xFF];
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            out
        }
        "latin1" => text
            .chars()
            .map(|ch| if (ch as u32) <= 0xFF { ch as u8 } else { b'?' })
            .collect(),
        _ => text.as_bytes().to_vec(),
    }
}

/// Atomically write bytes, preserving the mode of existing files.
pub fn write_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let mut temp = tempfile::Builder::new()
        .prefix(".mdview-")
        .suffix(".tmp")
        .tempfile_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file_mut().sync_all()?;
    if let Ok(metadata) = fs::metadata(path) {
        let _ = temp.as_file().set_permissions(metadata.permissions());
    }
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

/// Atomically write UTF-8 text, preserving the mode of existing files.
pub fn write_text(path: &Path, text: &str) -> io::Result<()> {
    write_bytes(path, text.as_bytes())
}

/// Atomic save using the encoding selected in a code document.
pub fn write_text_with_encoding(path: &Path, text: &str, encoding: &str) -> io::Result<()> {
    write_bytes(path, &encode_text(text, encoding))
}

/// Normalize to LF for the editor, remembering the original style.
pub fn normalize_newlines(text: &str) -> (String, String) {
    if text.contains("\r\n") {
        (text.replace("\r\n", "\n"), "\r\n".to_string())
    } else if text.contains('\r') {
        (text.replace('\r', "\n"), "\r".to_string())
    } else {
        (text.to_string(), "\n".to_string())
    }
}

pub fn file_uri(path: &Path) -> String {
    #[cfg(target_os = "linux")]
    {
        gio::File::for_path(path).uri().to_string()
    }
    #[cfg(windows)]
    {
        windows_file_uri(path)
    }
    #[cfg(all(not(target_os = "linux"), not(windows)))]
    {
        // RFC 8089 file URI. Encoding every byte outside the unreserved set is
        // always valid, even when the result is more conservative than gio's.
        let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
        let mut uri = String::from("file://");
        for &byte in absolute.to_string_lossy().as_bytes() {
            match byte {
                b'/' | b'-' | b'.' | b'_' | b'~' | b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => {
                    uri.push(byte as char)
                }
                _ => uri.push_str(&format!("%{byte:02X}")),
            }
        }
        uri
    }
}

/// RFC 8089 URI for a Windows path: `C:\notes\a b.md` becomes
/// `file:///C:/notes/a%20b.md`, and a UNC share keeps its server name.
#[cfg(windows)]
fn windows_file_uri(path: &Path) -> String {
    fn encode(out: &mut String, value: &str, keep_colon: bool) {
        for byte in value.bytes() {
            let unreserved = matches!(
                byte,
                b'/' | b'-' | b'.' | b'_' | b'~' | b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9'
            );
            if unreserved || (keep_colon && byte == b':') {
                out.push(byte as char);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }

    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let text = strip_verbatim(&absolute.to_string_lossy()).replace('\\', "/");
    let mut uri = String::new();
    if let Some(share) = text.strip_prefix("//") {
        // \\server\share\file -> file://server/share/file
        uri.push_str("file://");
        encode(&mut uri, share, false);
    } else {
        uri.push_str("file:///");
        encode(&mut uri, text.trim_start_matches('/'), true);
    }
    uri
}

/// Return a trailing-slash file URI for the directory containing `path`.
pub fn dir_uri(path: &Path) -> String {
    let directory = path.parent().unwrap_or_else(|| Path::new("."));
    let mut uri = file_uri(directory);
    while uri.ends_with('/') {
        uri.pop();
    }
    uri.push('/');
    uri
}

pub fn cwd_uri() -> String {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut uri = file_uri(&cwd);
    while uri.ends_with('/') {
        uri.pop();
    }
    uri.push('/');
    uri
}

#[cfg(not(target_os = "linux"))]
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = &value[index + 1..index + 3];
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Accept a plain path or a file:// URI and return a local path.
pub fn uri_to_path(value: &str) -> Option<PathBuf> {
    if value.is_empty() {
        return None;
    }
    if value.starts_with("file://") {
        #[cfg(target_os = "linux")]
        {
            return gio::File::for_uri(value).path();
        }
        #[cfg(windows)]
        {
            let rest = value.strip_prefix("file://").unwrap_or("");
            let rest = rest.strip_prefix("localhost").unwrap_or(rest);
            let decoded = percent_decode(rest);
            let path = if let Some(share) = decoded.strip_prefix("//") {
                format!(r"\\{}", share.replace('/', r"\"))
            } else if decoded.len() >= 3
                && decoded.starts_with('/')
                && decoded.as_bytes()[2] == b':'
            {
                // file:///C:/notes/a.md -> C:\notes\a.md
                decoded[1..].replace('/', r"\")
            } else {
                decoded.replace('/', r"\")
            };
            return Some(PathBuf::from(path));
        }
        #[cfg(all(not(target_os = "linux"), not(windows)))]
        {
            let rest = value.strip_prefix("file://").unwrap_or("");
            let rest = rest.strip_prefix("localhost").unwrap_or(rest);
            if !rest.starts_with('/') {
                return None;
            }
            return Some(PathBuf::from(percent_decode(rest)));
        }
    }
    if value.contains("://") {
        return None;
    }
    Some(PathBuf::from(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_uris_round_trip() {
        let directory = tempfile::tempdir().unwrap();
        for name in [
            "plain.md",
            "with space/notes & ideas.md",
            "with space/файл (draft).csv",
        ] {
            let path = directory.path().join(name);
            let uri = file_uri(&path);
            assert!(uri.starts_with("file:///"), "unexpected URI: {uri}");
            assert_eq!(
                uri_to_path(&uri),
                std::path::absolute(&path).ok(),
                "URI: {uri}"
            );
        }
    }

    #[test]
    fn dir_and_cwd_uris_end_with_slash() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("folder/notes.md");
        let uri = dir_uri(&path);
        assert!(uri.ends_with("/folder/"), "unexpected URI: {uri}");
        assert!(cwd_uri().ends_with('/'));
    }

    #[test]
    fn todo_txt_names_are_recognized() {
        for path in [
            "/tmp/todo.txt",
            "/tmp/TODO.txt",
            "/tmp/work.todo.txt",
            "/tmp/done.txt",
            "/tmp/tasks.todotxt",
            "/tmp/tasks.todo",
        ] {
            assert!(is_todoish(Path::new(path)), "not todoish: {path}");
            assert_eq!(
                document_kind(Some(Path::new(path))),
                "todo",
                "wrong kind: {path}"
            );
        }
        assert_eq!(document_kind(Some(Path::new("/tmp/notes.txt"))), "text");
        assert_eq!(document_kind(Some(Path::new("/tmp/notes.TXT"))), "text");
        assert_eq!(document_kind(Some(Path::new("/tmp/people.csv"))), "csv");
    }

    #[test]
    fn dot_files_are_recognized() {
        for path in ["/tmp/graph.dot", "/tmp/graph.gv", "/tmp/GRAPH.DOT"] {
            assert!(is_dotish(Path::new(path)), "not dotish: {path}");
            assert_eq!(
                document_kind(Some(Path::new(path))),
                "dot",
                "wrong kind: {path}"
            );
        }
        assert_eq!(document_kind_from_wire(Some("dot")), "dot");
        assert_eq!(default_untitled_name("dot"), "Untitled.dot");
        assert_eq!(default_extension("dot"), "dot");
    }

    #[test]
    fn untitled_names_follow_the_document_kind() {
        assert_eq!(document_kind_from_wire(Some("csv")), "csv");
        assert_eq!(document_kind_from_wire(Some("todo")), "todo");
        assert_eq!(document_kind_from_wire(Some("markdown")), "markdown");
        assert_eq!(document_kind_from_wire(Some("html")), "html");
        assert_eq!(document_kind_from_wire(None), "markdown");
        assert_eq!(default_untitled_name("markdown"), "Untitled.md");
        assert_eq!(default_untitled_name("csv"), "Untitled.csv");
        assert_eq!(default_untitled_name("todo"), "Untitled.todo.txt");
        assert_eq!(default_extension("markdown"), "md");
        assert_eq!(default_extension("csv"), "csv");
        assert_eq!(default_extension("todo"), "todo.txt");
        assert_eq!(default_untitled_name("html"), "Untitled.html");
        assert_eq!(default_extension("html"), "html");
        assert_eq!(document_kind_from_wire(Some("text")), "text");
        assert_eq!(default_untitled_name("text"), "Untitled.txt");
        assert_eq!(default_extension("text"), "txt");
    }

    #[test]
    fn draft_files_are_extensionless() {
        let name = draft_file_name(7, 123456789, 0);
        let path = Path::new(&name);
        assert_eq!(path.extension(), None);
        assert_eq!(
            path.file_stem().and_then(|stem| stem.to_str()),
            Some(name.as_str())
        );
    }

    #[test]
    fn html_files_are_recognized() {
        for path in ["/tmp/page.html", "/tmp/PAGE.HTM", "/tmp/page.xhtml"] {
            assert!(is_htmlish(Path::new(path)), "not HTML: {path}");
            assert_eq!(
                document_kind(Some(Path::new(path))),
                "html",
                "wrong kind: {path}"
            );
        }
        assert!(!is_htmlish(Path::new("/tmp/page.txt")));
    }

    #[test]
    fn companion_files_are_classified() {
        assert_eq!(companion_kind(Path::new("/tmp/site.css")), "css");
        assert_eq!(companion_kind(Path::new("/tmp/theme.scss")), "css");
        assert_eq!(companion_kind(Path::new("/tmp/app.js")), "js");
        assert_eq!(companion_kind(Path::new("/tmp/app.tsx")), "js");
        assert_eq!(companion_kind(Path::new("/tmp/fragment.html")), "html");
        assert_eq!(companion_kind(Path::new("/tmp/notes.txt")), "text");
    }

    #[test]
    fn manual_language_names_are_validated() {
        assert!(is_known_language("application/json"));
        assert!(is_known_language("text/x-rustsrc"));
        assert!(is_known_language("text/x-dart"));
        assert!(is_known_language("text/x-matlab"));
        assert!(is_known_language("text/x-vbnet"));
        assert!(is_known_language("application/graphql"));
        assert!(!is_known_language("application/x-not-a-language"));
        assert_eq!(known_language("application/json"), "application/json");
        assert_eq!(known_language("application/x-not-a-language"), "text");
    }

    #[test]
    fn plain_paths_are_accepted() {
        assert_eq!(
            uri_to_path("/tmp/plain.md"),
            Some(PathBuf::from("/tmp/plain.md"))
        );
        assert_eq!(uri_to_path("https://example.com/notes.md"), None);
    }

    #[test]
    fn line_endings_are_preserved() {
        assert_eq!(
            normalize_newlines("a\r\nb\r\n"),
            ("a\nb\n".to_string(), "\r\n".to_string())
        );
        assert_eq!(
            normalize_newlines("a\nb\n"),
            ("a\nb\n".to_string(), "\n".to_string())
        );
    }

    #[test]
    fn code_languages_follow_the_extension() {
        assert_eq!(language_for(Path::new("/tmp/main.rs")), "text/x-rustsrc");
        assert_eq!(
            language_for(Path::new("/tmp/app.ts")),
            "application/typescript"
        );
        assert_eq!(language_for(Path::new("/tmp/index.html")), "text/html");
        assert_eq!(
            language_for(Path::new("/tmp/data.json")),
            "application/json"
        );
        assert_eq!(language_for(Path::new("/tmp/notes.txt")), "text");
        assert_eq!(
            language_for(Path::new("/tmp/Dockerfile")),
            "text/x-dockerfile"
        );
        assert!(is_markdown_source(Path::new("/tmp/notes.md")));
        assert!(!is_markdown_source(Path::new("/tmp/notes.txt")));
    }

    #[test]
    fn popular_language_extensions_open_as_text() {
        let directory = tempfile::tempdir().unwrap();
        let cases = [
            ("app.javascript", "text/javascript"),
            ("legacy.jscript", "text/javascript"),
            ("main.ts", "application/typescript"),
            ("main.mts", "application/typescript"),
            ("main.cts", "application/typescript"),
            ("main.tsx", "application/typescript"),
            ("main.dart", "text/x-dart"),
            ("script.exs", "text/x-elixir"),
            ("server.erl", "text/x-erlang"),
            ("Main.hs", "text/x-haskell"),
            ("core.clj", "text/x-clojure"),
            ("Program.fs", "text/x-fsharp"),
            ("parser.ml", "text/x-ocaml"),
            ("plot.jl", "text/x-julia"),
            ("deploy.ps1", "text/x-powershell"),
            ("deploy.psd1", "text/x-powershell"),
            ("pipeline.groovy", "text/x-groovy"),
            ("tool.pl", "text/x-perl"),
            ("Module.pm", "text/x-perl"),
            ("legacy.vb", "text/x-vbnet"),
            ("form.pas", "text/x-delphi"),
            ("solver.f90", "text/x-fortran"),
            ("model.nim", "text/x-nim"),
            ("source.d", "text/x-d"),
            ("module.di", "text/x-d"),
            ("engine.cp", "text/x-c++src"),
            ("types.ipp", "text/x-c++src"),
            ("Ui.jav", "text/x-java"),
            ("legacy.ph3", "application/x-httpd-php"),
            ("tool.rbw", "text/x-ruby"),
            ("boot.asm", "text/x-x86asm"),
            ("start.s", "text/x-armasm"),
            ("module.wat", "text/x-wasm"),
            ("Makefile", "text/x-makefile"),
            ("rules.mk", "text/x-makefile"),
            ("rules.make", "text/x-makefile"),
            ("rules.gmk", "text/x-makefile"),
            ("CMakeLists.txt", "text/x-cmake"),
            ("build.gradle", "text/x-gradle"),
            ("Dockerfile.dev", "text/x-dockerfile"),
            ("app.dockerfile", "text/x-dockerfile"),
            ("schema.graphql", "application/graphql"),
            ("service.proto", "text/x-protobuf"),
            ("flake.nix", "text/x-nix"),
            ("legacy.php5", "application/x-httpd-php"),
        ];
        for (name, language) in cases {
            let path = directory.path().join(name);
            std::fs::write(&path, "sample\n").unwrap();
            assert_eq!(language_for(&path), language, "wrong language for {name}");
            assert!(
                is_probably_text_file(&path),
                "{name} should be treated as text"
            );
        }
        assert_eq!(language_for(Path::new("/tmp/model.m")), "text/x-objectivec");
    }

    #[test]
    fn encodings_round_trip() {
        for encoding in ["utf-8", "utf-8-bom", "utf-16le", "utf-16be", "latin1"] {
            let text = if encoding == "latin1" {
                "café\n"
            } else {
                "hello — world\n"
            };
            let bytes = encode_text(text, encoding);
            let (decoded, detected) = decode_text(&bytes);
            assert_eq!(decoded, text, "encoding {encoding} did not round-trip");
            assert_eq!(detected, encoding);
        }
    }

    #[test]
    fn image_extensions_are_classified() {
        let png = image_info(Path::new("/tmp/photo.PNG")).unwrap();
        assert_eq!(png.format, "PNG");
        assert_eq!(png.mime, "image/png");
        assert!(png.binary);

        let svg = image_info(Path::new("/tmp/drawing.svg")).unwrap();
        assert_eq!(svg.format, "SVG");
        assert!(!svg.binary);

        assert_eq!(
            image_info(Path::new("/tmp/clip.webp")).unwrap().format,
            "WebP"
        );
        assert_eq!(image_info(Path::new("/tmp/movie.mp4")), None);
        assert_eq!(image_info(Path::new("/tmp/notes.md")), None);
    }

    #[test]
    fn binary_files_are_not_mistaken_for_text() {
        let directory = tempfile::tempdir().unwrap();
        let text = directory.path().join("notes.txt");
        let binary = directory.path().join("image.bin");
        std::fs::write(&text, b"hello\nworld\n").unwrap();
        std::fs::write(&binary, [0u8, 1, 2, 3, 0, 4]).unwrap();
        assert!(is_probably_text_file(&text));
        assert!(!is_probably_text_file(&binary));
    }

    #[test]
    fn document_viewers_are_classified() {
        for (name, kind) in [
            ("/tmp/book.pdf", "pdf"),
            ("/tmp/book.epub", "epub"),
            ("/tmp/book.cbz", "cbz"),
        ] {
            let path = Path::new(name);
            assert!(is_document_viewer(path));
            assert!(is_supported(path));
            assert_eq!(document_kind(Some(path)), kind);
        }
        assert!(!is_document_viewer(Path::new("/tmp/book.txt")));
    }

    #[test]
    fn base64_and_text_readers_enforce_limits() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sample.txt");
        let content = "hello — text\n";
        std::fs::write(&path, content.as_bytes()).unwrap();
        let (encoded, size) = read_base64_file(&path, 1024).unwrap();
        assert_eq!(size, content.len() as u64);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap(),
            content.as_bytes()
        );
        assert!(read_base64_file(&path, 4).is_err());
        let (text, text_size) = read_text_file_limited(&path, 1024).unwrap();
        assert_eq!(text, content);
        assert_eq!(text_size, content.len() as u64);
        assert!(read_text_file_limited(&path, 4).is_err());

        let binary = directory.path().join("binary.txt");
        std::fs::write(&binary, [0xff, 0xfe, 0xfd]).unwrap();
        assert!(read_text_file_limited(&binary, 1024).is_err());
    }

    #[test]
    fn asset_reads_stay_inside_the_assets_directory() {
        let directory = tempfile::tempdir().unwrap();
        let nested = directory.path().join("vendor");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("asset.bin"), [1u8, 2, 3]).unwrap();
        let (encoded, size) =
            read_asset_base64(directory.path(), "vendor/asset.bin", 1024).unwrap();
        assert_eq!(size, 3);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap(),
            vec![1, 2, 3]
        );
        assert!(read_asset_base64(directory.path(), "../outside", 1024).is_err());
        assert!(read_asset_base64(directory.path(), "/etc/passwd", 1024).is_err());
    }

    #[test]
    fn vendored_viewer_and_navigation_assets_are_present() {
        let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("assets");
        for relative in [
            "vendor/pdfjs/pdf.min.js",
            "vendor/pdfjs/pdf.worker.min.js",
            "vendor/jszip/jszip.min.js",
            "vendor/treesitter/tree-sitter.js",
            "vendor/treesitter/tree-sitter.wasm",
            "vendor/treesitter/grammars/tree-sitter-javascript.wasm",
            "vendor/treesitter/grammars/tree-sitter-python.wasm",
            "vendor/treesitter/grammars/tree-sitter-yaml.wasm",
        ] {
            assert!(
                assets.join(relative).is_file(),
                "missing bundled asset: {relative}"
            );
        }
        let (_, size) = read_asset_base64(
            &assets,
            "vendor/treesitter/grammars/tree-sitter-javascript.wasm",
            MAX_ASSET_BYTES,
        )
        .unwrap();
        assert!(size > 100_000);
    }
}
