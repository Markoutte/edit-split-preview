//! Small file helpers shared by the window and the exporter.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use gtk::gio;
use gtk::gio::prelude::*;

pub const MARKDOWN_EXTENSIONS: &[&str] = &[".md", ".markdown", ".mdown", ".mkd", ".mdx", ".txt"];
pub const CSV_EXTENSIONS: &[&str] = &[".csv", ".tsv", ".tab"];

pub fn is_markdownish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    MARKDOWN_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_csvish(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    CSV_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
}

pub fn is_supported(path: &Path) -> bool {
    is_markdownish(path) || is_csvish(path)
}

pub fn document_kind(path: Option<&Path>) -> &'static str {
    match path {
        Some(path) if is_csvish(path) => "csv",
        _ => "markdown",
    }
}

pub fn normalize_path(value: &str) -> PathBuf {
    let expanded = if value == "~" {
        glib::home_dir()
    } else if let Some(rest) = value.strip_prefix("~/") {
        glib::home_dir().join(rest)
    } else {
        PathBuf::from(value)
    };
    std::path::absolute(&expanded).unwrap_or(expanded)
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
    gio::File::for_path(path).uri().to_string()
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

/// Accept a plain path or a file:// URI and return a local path.
pub fn uri_to_path(value: &str) -> Option<PathBuf> {
    if value.is_empty() {
        return None;
    }
    if value.starts_with("file://") {
        return gio::File::for_uri(value).path();
    }
    if value.contains("://") {
        return None;
    }
    Some(PathBuf::from(value))
}
