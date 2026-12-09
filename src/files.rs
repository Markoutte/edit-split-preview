//! Small file helpers shared by the window and the exporter.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[cfg(target_os = "linux")]
use gtk::gio;
#[cfg(target_os = "linux")]
use gtk::gio::prelude::*;

pub const MARKDOWN_EXTENSIONS: &[&str] = &[".md", ".markdown", ".mdown", ".mkd", ".mdx", ".txt"];
pub const CSV_EXTENSIONS: &[&str] = &[".csv", ".tsv", ".tab"];
/// Graphviz source files. `.dot` is the canonical extension; `.gv` is the other
/// common one.
pub const DOT_EXTENSIONS: &[&str] = &[".dot", ".gv"];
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

pub fn is_supported(path: &Path) -> bool {
    is_markdownish(path) || is_csvish(path) || is_todoish(path) || is_dotish(path)
}

pub fn document_kind(path: Option<&Path>) -> &'static str {
    match path {
        Some(path) if is_todoish(path) => "todo",
        Some(path) if is_dotish(path) => "dot",
        Some(path) if is_csvish(path) => "csv",
        _ => "markdown",
    }
}

/// Normalize a kind received from the web UI or a bridge message.
pub fn document_kind_from_wire(kind: Option<&str>) -> &'static str {
    match kind {
        Some("csv") => "csv",
        Some("todo") => "todo",
        Some("dot") => "dot",
        _ => "markdown",
    }
}

/// Suggested file name for an untitled document of this kind.
pub fn default_untitled_name(kind: &str) -> &'static str {
    match kind {
        "csv" => "Untitled.csv",
        "todo" => "Untitled.todo.txt",
        "dot" => "Untitled.dot",
        _ => "Untitled.md",
    }
}

/// Extension used when a save dialog receives a name without one.
pub fn default_extension(kind: &str) -> &'static str {
    match kind {
        "csv" => "csv",
        "todo" => "todo.txt",
        "dot" => "dot",
        _ => "md",
    }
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

/// Atomically write UTF-8 text, preserving the mode of existing files.
pub fn write_text(path: &Path, text: &str) -> io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let mut temp = tempfile::Builder::new()
        .prefix(".mdview-")
        .suffix(".tmp")
        .tempfile_in(parent)?;
    temp.write_all(text.as_bytes())?;
    temp.as_file_mut().sync_all()?;
    if let Ok(metadata) = fs::metadata(path) {
        let _ = temp.as_file().set_permissions(metadata.permissions());
    }
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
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
        assert_eq!(document_kind(Some(Path::new("/tmp/notes.txt"))), "markdown");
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
        assert_eq!(document_kind_from_wire(None), "markdown");
        assert_eq!(default_untitled_name("markdown"), "Untitled.md");
        assert_eq!(default_untitled_name("csv"), "Untitled.csv");
        assert_eq!(default_untitled_name("todo"), "Untitled.todo.txt");
        assert_eq!(default_extension("markdown"), "md");
        assert_eq!(default_extension("csv"), "csv");
        assert_eq!(default_extension("todo"), "todo.txt");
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
}
