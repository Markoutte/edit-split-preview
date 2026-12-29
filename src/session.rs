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
const MAX_SESSION_WINDOWS: usize = 64;

/// Drafts are extensionless and therefore not recognized by extension, but
/// they are still restored.
fn restorable(path: &Path) -> bool {
    // Rich formats, untitled drafts, and source/plain-text files all survive a
    // restart. Binary files are deliberately not part of the workspace.
    files::is_draft_path(path)
        || files::is_supported(path)
        || files::is_probably_text_file(path)
}

#[derive(Clone)]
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
    /// One entry per path: the view mode remembered for that document.
    pub modes: Vec<Option<String>>,
    /// Native window frame in screen coordinates `[x, y, width, height]`.
    /// None for a new window or a session written by an older build.
    pub frame: Option<[f64; 4]>,
    /// Whether the left workspace sidebar was open when the window closed.
    pub sidebar_open: bool,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            paths: Vec::new(),
            active: 0,
            roots: Vec::new(),
            pinned: Vec::new(),
            kinds: Vec::new(),
            modes: Vec::new(),
            frame: None,
            sidebar_open: true,
        }
    }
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
#[allow(dead_code)]
pub fn load() -> Session {
    store_path()
        .map(|path| load_from(&path))
        .unwrap_or_default()
}

#[allow(dead_code)]
fn load_from(path: &Path) -> Session {
    let Ok(raw) = fs::read_to_string(path) else {
        return Session::default();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Session::default();
    };
    parse_session(&value)
}

fn parse_session(value: &Value) -> Session {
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
    let mode_values = value
        .get("modes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let root_values = value
        .get("roots")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut session = Session::default();
    session.sidebar_open = value
        .get("sidebarOpen")
        .and_then(Value::as_bool)
        .unwrap_or(true);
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
        session.modes.push(
            mode_values
                .get(index)
                .and_then(Value::as_str)
                .filter(|mode| matches!(*mode, "edit" | "split" | "preview"))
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
    session.frame = value.get("frame").and_then(Value::as_array).and_then(|frame| {
        let values = frame
            .iter()
            .take(4)
            .map(Value::as_f64)
            .collect::<Option<Vec<_>>>()?;
        if values.len() != 4 || values.iter().any(|value| !value.is_finite()) {
            return None;
        }
        if values[2] <= 0.0 || values[3] <= 0.0 {
            return None;
        }
        Some([values[0], values[1], values[2], values[3]])
    });
    session
}

/// Read every saved window workspace. Older single-window sessions (a bare
/// `paths`/`roots` object) become one window; a missing file means no windows,
/// so the caller can open a fresh blank one.
pub fn load_windows() -> Vec<Session> {
    store_path()
        .map(|path| load_windows_from(&path))
        .unwrap_or_default()
}

fn load_windows_from(path: &Path) -> Vec<Session> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    match value.get("windows").and_then(Value::as_array) {
        Some(windows) => windows
            .iter()
            .take(MAX_SESSION_WINDOWS)
            .map(parse_session)
            .collect(),
        None => vec![parse_session(&value)],
    }
}

/// Persist the current ordered document list, the active document index,
/// which paths are pinned and the kind of each untitled draft. `active`
/// indexes `paths` (not the tab vector); `pinned` and `kinds` are aligned with
/// `paths` and missing entries default to false / no stored kind.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[allow(dead_code)]
pub fn save(paths: &[PathBuf], active: usize, pinned: &[bool], kinds: &[Option<String>]) {
    let Some(path) = store_path() else {
        return;
    };
    save_to(&path, paths, active, pinned, kinds, &[], &[], true);
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[allow(dead_code)]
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
    save_to(&path, paths, active, pinned, kinds, &[], roots, true);
}

/// Persist all windows. The top-level fields mirror the first window so older
/// builds of the app still restore at least that workspace; this build reads
/// the ordered `windows` array.
pub fn save_windows(windows: &[Session]) {
    let Some(path) = store_path() else {
        return;
    };
    save_windows_to(&path, windows);
}

fn save_windows_to(path: &Path, windows: &[Session]) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payloads = windows
        .iter()
        .take(MAX_SESSION_WINDOWS)
        .map(workspace_payload)
        .collect::<Vec<_>>();
    let mut object = serde_json::Map::new();
    if let Some(first) = payloads.first().and_then(Value::as_object) {
        for (key, value) in first {
            object.insert(key.clone(), value.clone());
        }
    }
    object.insert("version".to_string(), json!(2));
    object.insert("windows".to_string(), Value::Array(payloads));
    let Ok(text) = serde_json::to_string_pretty(&Value::Object(object)) else {
        return;
    };
    let _ = files::write_text(path, &format!("{text}\n"));
}

fn workspace_payload(session: &Session) -> Value {
    workspace_payload_from(
        &session.paths,
        session.active,
        &session.pinned,
        &session.kinds,
        &session.modes,
        &session.roots,
        session.frame,
        session.sidebar_open,
    )
}

#[allow(dead_code)]
fn save_to(
    path: &Path,
    paths: &[PathBuf],
    active: usize,
    pinned: &[bool],
    kinds: &[Option<String>],
    modes: &[Option<String>],
    roots: &[PathBuf],
    sidebar_open: bool,
) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = workspace_payload_from(
        paths,
        active,
        pinned,
        kinds,
        modes,
        roots,
        None,
        sidebar_open,
    );
    let Ok(text) = serde_json::to_string_pretty(&payload) else {
        return;
    };
    let _ = files::write_text(path, &format!("{text}\n"));
}

fn workspace_payload_from(
    paths: &[PathBuf],
    active: usize,
    pinned: &[bool],
    kinds: &[Option<String>],
    modes: &[Option<String>],
    roots: &[PathBuf],
    frame: Option<[f64; 4]>,
    sidebar_open: bool,
) -> Value {
    let mut seen = HashSet::new();
    let mut kept = Vec::new();
    let mut kept_pinned = Vec::new();
    let mut kept_kinds = Vec::new();
    let mut kept_modes = Vec::new();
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
        kept_modes.push(modes.get(index).cloned().flatten());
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
    let session_frame = frame
        .map(|frame| json!([frame[0], frame[1], frame[2], frame[3]]))
        .unwrap_or(Value::Null);

    json!({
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
        "modes": kept_modes,
        "frame": session_frame,
        "sidebarOpen": sidebar_open,
    })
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
            &[Some("preview".to_string()), None, Some("edit".to_string()), None],
            &[dir.path().to_path_buf()],
            false,
        );
        let restored = load_from(&store);
        assert_eq!(restored.paths, vec![first, second]);
        assert_eq!(restored.active, 1);
        assert_eq!(restored.roots, vec![dir.path().to_path_buf()]);
        assert_eq!(restored.pinned, vec![true, false]);
        assert_eq!(restored.kinds, vec![Some("markdown".to_string()), None]);
        assert_eq!(
            restored.modes,
            vec![Some("preview".to_string()), Some("edit".to_string())]
        );
        assert!(!restored.sidebar_open);
    }

    #[test]
    fn multiple_windows_round_trip_independently() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.md");
        let second = dir.path().join("second.rs");
        let third = dir.path().join("third.txt");
        fs::write(&first, "# first").unwrap();
        fs::write(&second, "fn main() {}").unwrap();
        fs::write(&third, "hello").unwrap();
        let root = dir.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let store = dir.path().join("session.json");

        let windows = vec![
            Session {
                paths: vec![first.clone()],
                active: 0,
                roots: vec![],
                pinned: vec![true],
                kinds: vec![None],
                modes: vec![Some("split".to_string())],
                frame: None,
                sidebar_open: false,
            },
            Session {
                paths: vec![second.clone(), third.clone()],
                active: 1,
                roots: vec![root.clone()],
                pinned: vec![false, true],
                kinds: vec![None, None],
                modes: vec![Some("edit".to_string()), Some("preview".to_string())],
                frame: Some([120.0, 140.0, 900.0, 700.0]),
                sidebar_open: true,
            },
        ];
        save_windows_to(&store, &windows);
        let restored = load_windows_from(&store);
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].paths, vec![first.clone()]);
        assert!(!restored[0].sidebar_open);
        assert_eq!(restored[1].paths, vec![second, third]);
        assert_eq!(restored[1].active, 1);
        assert_eq!(restored[1].roots, vec![root]);
        assert_eq!(restored[1].pinned, vec![false, true]);
        assert_eq!(restored[1].frame, Some([120.0, 140.0, 900.0, 700.0]));
        assert!(restored[1].sidebar_open);
        // The legacy top-level fields still describe the first window.
        let legacy = load_from(&store);
        assert_eq!(legacy.paths, vec![first]);
        assert!(!legacy.sidebar_open);
    }

    #[test]
    fn missing_active_path_falls_back_to_first_tab() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.md");
        fs::write(&first, "# first").unwrap();
        let store = dir.path().join("session.json");

        save_to(&store, &[first], 4, &[false], &[None], &[], &[], true);
        let restored = load_from(&store);
        assert_eq!(restored.paths.len(), 1);
        assert_eq!(restored.active, 0);
        assert_eq!(restored.pinned, vec![false]);
        assert_eq!(restored.kinds, vec![None]);
        assert!(restored.sidebar_open);
    }

    #[test]
    fn legacy_session_without_sidebar_state_defaults_to_open() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("session.json");
        fs::write(
            &store,
            r#"{"paths":[],"active":0,"roots":[],"pinned":[],"kinds":[],"modes":[]}"#,
        )
        .unwrap();
        assert!(load_from(&store).sidebar_open);
        assert!(load_windows_from(&store)[0].sidebar_open);
    }
}
