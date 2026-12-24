//! Functions the shared document model calls into the Windows shell.
//!
//! The names and signatures mirror `src/macos/backend.rs`, but these are plain
//! Rust calls on the UI thread rather than C bindings: the Win32 window and the
//! WebView2 controllers are implemented in `shell.rs`.

use crate::windows::dialogs::{self, Dialog};
use crate::windows::shell;
use crate::windows::watch;

/// Menu / keyboard commands. Mirrors the `MDV_CMD_*` enum used by the macOS
/// shell; the web UI sends these ids over the bridge.
pub const CMD_NEW: i32 = 1;
pub const CMD_OPEN: i32 = 2;
pub const CMD_SAVE: i32 = 3;
pub const CMD_SAVE_AS: i32 = 4;
pub const CMD_RELOAD: i32 = 5;
pub const CMD_EXPORT: i32 = 6;
pub const CMD_FULLSCREEN: i32 = 7;
pub const CMD_SHORTCUTS: i32 = 8;
pub const CMD_ABOUT: i32 = 9;
pub const CMD_CLOSE_TAB: i32 = 10;
pub const CMD_SELECT_TAB: i32 = 11;
pub const CMD_MODE_EDIT: i32 = 12;
pub const CMD_MODE_SPLIT: i32 = 13;
pub const CMD_MODE_PREVIEW: i32 = 14;
pub const CMD_TOGGLE_THEME: i32 = 15;
pub const CMD_ZOOM_IN: i32 = 16;
pub const CMD_ZOOM_OUT: i32 = 17;
pub const CMD_ZOOM_RESET: i32 = 18;
pub const CMD_UNDO: i32 = 19;
pub const CMD_REDO: i32 = 20;
pub const CMD_SELECT_ALL: i32 = 21;
pub const CMD_SYSTEM_THEME: i32 = 22;
pub const CMD_NEW_TAB: i32 = 23;
pub const CMD_SETTINGS: i32 = 24;
pub const CMD_OPEN_FOLDER: i32 = 25;

pub fn create_window(win: u64) {
    shell::create_window(win);
}

pub fn present(win: u64) {
    shell::present(win);
}

pub fn close_window(win: u64) {
    shell::close_window(win);
}

pub fn set_app_icon(path: &str) {
    shell::set_app_icon(path);
}

pub fn window_set_title(win: u64, title: &str) {
    shell::set_title(win, title);
}

pub fn window_toggle_fullscreen(win: u64) {
    shell::toggle_fullscreen(win);
}

pub fn window_is_maximized(win: u64) -> bool {
    shell::is_maximized(win)
}

/// Whether the header should fade into the document. The web UI derives this
/// from the active document kind, so nothing native is needed beyond state.
pub fn window_set_doc_state(
    win: u64,
    _has_doc: bool,
    _has_path: bool,
    _dirty: bool,
    _save_enabled: bool,
) {
    let _ = win;
}

/// The view switch lives in the web UI on Windows; the shared model still calls
/// this so macOS and Windows keep the same backend surface.
pub fn window_sync_mode(win: u64, _mode: &str) {
    let _ = win;
}

pub fn window_set_mode_visible(win: u64, _visible: bool) {
    let _ = win;
}

pub fn window_apply_theme(win: u64, theme: &str) {
    shell::apply_theme(win, theme == "dark");
}

pub fn window_set_header_transparent(win: u64, transparent: bool) {
    shell::set_header_transparent(win, transparent);
}

pub fn tab_create(win: u64, tab: u64, index_uri: &str) {
    shell::tab_create(win, tab, index_uri);
}

pub fn tab_load(win: u64, tab: u64, uri: &str) {
    shell::tab_load(win, tab, uri);
}

pub fn tab_remove(win: u64, tab: u64) {
    shell::tab_remove(win, tab);
}

pub fn tab_select(win: u64, tab: u64) {
    shell::tab_select(win, tab);
}

/// The tab strip is drawn by the web UI on Windows; labels and dirty marks
/// arrive through the shared model's `setUiState` call.
pub fn tab_update(win: u64, tab: u64, _title: &str, _dirty: bool, _tooltip: &str) {
    let _ = (win, tab);
}

pub fn tab_set_bar_visible(win: u64, _visible: bool) {
    let _ = win;
}

/// The Windows tab strip is drawn by the page, so ordering and pinning are
/// reflected through the shared `setUiState` payload instead of native calls.
pub fn tab_reorder(win: u64, _tab: u64, _index: usize) {
    let _ = win;
}

pub fn tab_set_pinned(win: u64, _tab: u64, _pinned: bool) {
    let _ = win;
}

pub fn tab_set_zoom(win: u64, tab: u64, zoom: f64) {
    shell::tab_set_zoom(win, tab, zoom);
}

pub fn tab_set_background(win: u64, tab: u64, color: &str) {
    shell::tab_set_background(win, tab, color);
}

pub fn tab_focus(win: u64, tab: u64) {
    shell::tab_focus(win, tab);
}

pub fn tab_eval(win: u64, tab: u64, script: &str, request: u64, _return_string: bool) {
    shell::tab_eval(win, tab, script, request);
}

pub fn tab_watch(win: u64, tab: u64, path: &str) {
    watch::watch(win, tab, path);
}

pub fn tab_unwatch(_win: u64, tab: u64) {
    watch::unwatch(tab);
}

pub fn dialog_open(win: u64, request: u64, dir: Option<&str>) {
    dialogs::queue(
        win,
        Dialog::Open {
            request,
            dir: dir.map(str::to_string),
        },
    );
}

pub fn dialog_folder(win: u64, request: u64, dir: Option<&str>) {
    dialogs::queue(
        win,
        Dialog::Folder {
            request,
            dir: dir.map(str::to_string),
        },
    );
}

pub fn dialog_save(win: u64, request: u64, dir: Option<&str>, name: &str, ext: &str, title: &str) {
    dialogs::queue(
        win,
        Dialog::Save {
            request,
            dir: dir.map(str::to_string),
            name: name.to_string(),
            extension: ext.to_string(),
            title: title.to_string(),
        },
    );
}

pub fn dialog_confirm(
    win: u64,
    request: u64,
    title: &str,
    detail: &str,
    accept: &str,
    reject: &str,
    cancel: &str,
) {
    dialogs::queue(
        win,
        Dialog::Confirm {
            request,
            title: title.to_string(),
            detail: detail.to_string(),
            accept: accept.to_string(),
            reject: reject.to_string(),
            cancel: cancel.to_string(),
        },
    );
}

pub fn dialog_alert(win: u64, title: &str, detail: &str) {
    dialogs::queue(
        win,
        Dialog::Alert {
            title: title.to_string(),
            detail: detail.to_string(),
        },
    );
}

pub fn show_about(version: &str) {
    dialogs::show_about(version);
}

pub fn open_external(uri: &str) {
    shell::open_external(uri);
}

pub fn system_is_dark() -> bool {
    shell::system_is_dark()
}

pub fn app_terminate() {
    shell::app_terminate();
}

pub fn later(request: u64, ms: u32) {
    shell::later(request, ms);
}
