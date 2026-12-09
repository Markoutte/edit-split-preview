//! Recent documents for macOS.
//!
//! Linux uses the desktop's recent-files store through `GtkRecentManager`.
//! macOS has no equivalent public per-user API that is useful here, so the
//! list lives in the existing `~/Library/Application Support/Markdown Viewer/`
//! folder (the legacy name is kept so recent files survive the app rename).

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::files;

const MAX_RECENTS: usize = 8;

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

pub fn store_path() -> Option<PathBuf> {
    Some(home_dir()?.join("Library/Application Support/Markdown Viewer/recents.json"))
}

fn read_paths() -> Vec<PathBuf> {
    let Some(path) = store_path() else {
        return Vec::new();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(values) = serde_json::from_str::<Vec<Value>>(raw.as_str()) else {
        return Vec::new();
    };
    values
        .into_iter()
        .filter_map(|value| value.as_str().map(PathBuf::from))
        .collect()
}

fn write_paths(paths: &[PathBuf]) {
    let Some(path) = store_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let values: Vec<Value> = paths
        .iter()
        .map(|path| Value::String(path.to_string_lossy().into_owned()))
        .collect();
    let Ok(text) = serde_json::to_string_pretty(&values) else {
        return;
    };
    let _ = files::write_text(&path, &format!("{text}\n"));
}

/// The recent list shown on the welcome screen, newest first.
pub fn entries() -> Vec<Value> {
    read_paths()
        .into_iter()
        .filter(|path| path.is_file() && files::is_supported(path))
        .take(MAX_RECENTS)
        .map(|path| {
            json!({
                "path": path.to_string_lossy(),
                "name": path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                "dir": path
                    .parent()
                    .map(|dir| dir.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            })
        })
        .collect()
}

pub fn add(path: &Path) {
    let path = path.to_path_buf();
    let mut paths: Vec<PathBuf> = read_paths()
        .into_iter()
        .filter(|existing| existing != &path)
        .collect();
    paths.insert(0, path);
    paths.retain(|existing| existing.is_file() && files::is_supported(existing));
    paths.truncate(MAX_RECENTS);
    write_paths(&paths);
}
