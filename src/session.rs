//! Persisted list of open documents restored at the next launch.
//!
//! The store is intentionally tiny: an ordered list of file paths, a parallel
//! list of pinned flags plus the index of the active document. Untitled
//! documents are represented by their temporary draft files under the app's
//! drafts folder; drafts have no file extension, so their document kind is
//! stored alongside the path. Welcome tabs have no path and are not restored.
//! Missing or unsupported files are skipped.

use std::collections::HashSet;
#[cfg(not(target_os = "windows"))]
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::files;

const MAX_SESSION_TABS: usize = 64;

/// Drafts are extensionless and therefore not recognized by extension, but
/// they are still restored.
fn restorable(path: &Path) -> bool {
    files::is_draft_path(path) || files::is_supported(path)
}

#[derive(Default)]
pub struct Session {
    pub paths: Vec<PathBuf>,
    pub active: usize,
    /// Folder roots shown in the workspace sidebar.
    pub roots: Vec<PathBuf>,
    /// One flag per path; pinned tabs are restored in the same pinned group.
    pub pinned: Vec<bool>,
    /// One entry per path. Untitled documents store their kind here because
    /// the temporary draft file has no extension to infer it from.
    pub kinds: Vec<Option<String>>,
}

#[cfg(not(target_os = "windows"))]
fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME").map(PathBuf::from)
}

/// Per-user state folder on Linux. The window remembers its size here as well
/// as the session.
#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
pub fn state_dir() -> Option<PathBuf> {
    if let Some(dir) = env::var_os("XDG_STATE_HOME").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(dir).join("markdown-viewer"));
    }
    Some(home_dir()?.join(".local/state/markdown-viewer"))
}

fn store_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        // Keep the legacy support-folder name so existing sessions survive
        // the application rename.
        Some(home_dir()?.join("Library/Application Support/Markdown Viewer/session.json"))
    }
    #[cfg(target_os = "windows")]
    {
        Some(files::app_data_dir()?.join("session.json"))
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        Some(state_dir()?.join("session.json"))
    }
}

/// Read the last session, dropping duplicates and paths that no longer exist.
pub fn load() -> Session {
    store_path()
        .map(|path| load_from(&path))
        .unwrap_or_default()
}

fn load_from(path: &Path) -> Session {
    let Ok(raw) = fs::read_to_string(path) else {
        return Session::default();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Session::default();
    };
    let values = value
        .get("paths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let requested_active = value.get("active").and_then(Value::as_u64).unwrap_or(0) as usize;
    let pinned_values = value
        .get("pinned")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let kind_values = value
        .get("kinds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let root_values = value
        .get("roots")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut session = Session::default();
    let mut seen = HashSet::new();
    let mut seen_roots = HashSet::new();
    let mut active_mapped = false;
    for (index, value) in values.iter().enumerate() {
        let Some(path) = value.as_str().map(PathBuf::from) else {
            continue;
        };
        if !path.is_file() || !restorable(&path) || !seen.insert(path.clone()) {
            continue;
        }
        if index == requested_active {
            session.active = session.paths.len();
            active_mapped = true;
        }
        session.paths.push(path);
        let pinned = pinned_values
            .get(index)
            .and_then(Value::as_bool)
            .unwrap_or(false);
        session.pinned.push(pinned);
        session.kinds.push(
            kind_values
                .get(index)
                .and_then(Value::as_str)
                .map(str::to_string),
        );
        if session.paths.len() >= MAX_SESSION_TABS {
            break;
        }
    }
    for value in root_values {
        let Some(path) = value.as_str().map(PathBuf::from) else {
            continue;
        };
        if !path.is_dir() || !seen_roots.insert(path.clone()) {
            continue;
        }
        session.roots.push(path);
        if session.roots.len() >= MAX_SESSION_TABS {
            break;
        }
    }
    if !active_mapped {
        session.active = 0;
    }
    if session.active >= session.paths.len() {
        session.active = session.paths.len().saturating_sub(1);
    }
    session
}

/// Persist the current ordered document list, the active document index,
/// which paths are pinned and the kind of each untitled draft. `active`
/// indexes `paths` (not the tab vector); `pinned` and `kinds` are aligned with
/// `paths` and missing entries default to false / no stored kind.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn save(paths: &[PathBuf], active: usize, pinned: &[bool], kinds: &[Option<String>]) {
    let Some(path) = store_path() else {
        return;
    };
    save_to(&path, paths, active, pinned, kinds, &[]);
}

pub fn save_workspace(
    paths: &[PathBuf],
    active: usize,
    pinned: &[bool],
    kinds: &[Option<String>],
    roots: &[PathBuf],
) {
    let Some(path) = store_path() else {
        return;
    };
    save_to(&path, paths, active, pinned, kinds, roots);
}

fn save_to(
    path: &Path,
    paths: &[PathBuf],
    active: usize,
    pinned: &[bool],
    kinds: &[Option<String>],
    roots: &[PathBuf],
) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    let mut seen = HashSet::new();
    let mut kept = Vec::new();
    let mut kept_pinned = Vec::new();
    let mut kept_kinds = Vec::new();
    let mut saved_active = 0;
    let mut active_mapped = false;
    for (index, path) in paths.iter().enumerate() {
        if !path.is_file() || !restorable(path) || !seen.insert(path.clone()) {
            continue;
        }
        if index == active {
            saved_active = kept.len();
            active_mapped = true;
        }
        kept.push(path.clone());
        kept_pinned.push(pinned.get(index).copied().unwrap_or(false));
        kept_kinds.push(kinds.get(index).cloned().flatten());
        if kept.len() >= MAX_SESSION_TABS {
            break;
        }
    }
    if !active_mapped {
        saved_active = 0;
    }
    let mut seen_roots = HashSet::new();
    let kept_roots = roots
        .iter()
        .filter(|root| root.is_dir() && seen_roots.insert((*root).clone()))
        .take(MAX_SESSION_TABS)
        .collect::<Vec<_>>();

    let payload = json!({
        "paths": kept
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect::<Vec<_>>(),
        "active": saved_active,
        "roots": kept_roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect::<Vec<_>>(),
        "pinned": kept_pinned,
        "kinds": kept_kinds,
    });
    let Ok(text) = serde_json::to_string_pretty(&payload) else {
        return;
    };
    let _ = files::write_text(path, &format!("{text}\n"));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_round_trips_and_skips_missing_or_duplicate_paths() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.md");
        let second = dir.path().join("second.csv");
        let missing = dir.path().join("missing.md");
        fs::write(&first, "# first").unwrap();
        fs::write(&second, "a,b\n1,2\n").unwrap();
        let store = dir.path().join("state/session.json");

        save_to(
            &store,
            &[first.clone(), missing, second.clone(), first.clone()],
            2,
            &[true, true, false, false],
            &[
                Some("markdown".to_string()),
                None,
                None,
                Some("html".to_string()),
            ],
            &[dir.path().to_path_buf()],
        );
        let restored = load_from(&store);
        assert_eq!(restored.paths, vec![first, second]);
        assert_eq!(restored.active, 1);
        assert_eq!(restored.roots, vec![dir.path().to_path_buf()]);
        assert_eq!(restored.pinned, vec![true, false]);
        assert_eq!(restored.kinds, vec![Some("markdown".to_string()), None]);
    }

    #[test]
    fn missing_active_path_falls_back_to_first_tab() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.md");
        fs::write(&first, "# first").unwrap();
        let store = dir.path().join("session.json");

        save_to(&store, &[first], 4, &[false], &[None], &[]);
        let restored = load_from(&store);
        assert_eq!(restored.paths.len(), 1);
        assert_eq!(restored.active, 0);
        assert_eq!(restored.pinned, vec![false]);
        assert_eq!(restored.kinds, vec![None]);
    }
}
