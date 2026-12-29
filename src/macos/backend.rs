//! C bindings for the AppKit/WKWebView shell (`shell.m`).
//!
//! Every call must happen on the main thread, which is where all shell
//! callbacks arrive as well.

use std::ffi::CString;
use std::os::raw::{c_char, c_double, c_int};

/// Menu / toolbar / keyboard commands. Mirrors the `MDV_CMD_*` enum in shell.h.
pub const CMD_NEW: c_int = 1;
pub const CMD_OPEN: c_int = 2;
pub const CMD_SAVE: c_int = 3;
pub const CMD_SAVE_AS: c_int = 4;
pub const CMD_RELOAD: c_int = 5;
pub const CMD_EXPORT: c_int = 6;
pub const CMD_FULLSCREEN: c_int = 7;
pub const CMD_SHORTCUTS: c_int = 8;
pub const CMD_ABOUT: c_int = 9;
pub const CMD_CLOSE_TAB: c_int = 10;
pub const CMD_SELECT_TAB: c_int = 11;
pub const CMD_MODE_EDIT: c_int = 12;
pub const CMD_MODE_SPLIT: c_int = 13;
pub const CMD_MODE_PREVIEW: c_int = 14;
pub const CMD_TOGGLE_THEME: c_int = 15;
pub const CMD_ZOOM_IN: c_int = 16;
pub const CMD_ZOOM_OUT: c_int = 17;
pub const CMD_ZOOM_RESET: c_int = 18;
pub const CMD_UNDO: c_int = 19;
pub const CMD_REDO: c_int = 20;
pub const CMD_SELECT_ALL: c_int = 21;
pub const CMD_SYSTEM_THEME: c_int = 22;
pub const CMD_NEW_TAB: c_int = 23;
pub const CMD_SETTINGS: c_int = 24;
pub const CMD_OPEN_FOLDER: c_int = 25;
pub const CMD_NEW_WINDOW: c_int = 26;

extern "C" {
    fn mdv_run_app(debug: c_int);
    fn mdv_set_app_icon(path: *const c_char);

    fn mdv_window_create(win: u64);
    fn mdv_window_present(win: u64);
    fn mdv_window_close(win: u64);
    fn mdv_window_action(win: u64, action: *const c_char);
    fn mdv_window_is_maximized(win: u64) -> c_int;
    fn mdv_window_set_title(win: u64, title: *const c_char);
    fn mdv_window_get_frame(win: u64, x: *mut c_double, y: *mut c_double,
                            width: *mut c_double, height: *mut c_double) -> c_int;
    fn mdv_window_set_frame(win: u64, x: c_double, y: c_double,
                            width: c_double, height: c_double);
    fn mdv_set_language(locale: *const c_char);
    fn mdv_window_toggle_fullscreen(win: u64);
    fn mdv_window_set_doc_state(
        win: u64,
        has_doc: c_int,
        has_path: c_int,
        dirty: c_int,
        save_enabled: c_int,
    );
    fn mdv_window_sync_mode(win: u64, mode: *const c_char);
    fn mdv_window_set_mode_visible(win: u64, visible: c_int);
    fn mdv_window_apply_theme(win: u64, theme: *const c_char);
    fn mdv_window_set_header_transparent(win: u64, transparent: c_int);

    fn mdv_tab_create(win: u64, tab: u64, index_uri: *const c_char);
    fn mdv_tab_load(win: u64, tab: u64, uri: *const c_char);
    fn mdv_tab_select(win: u64, tab: u64);
    fn mdv_tab_set_bar_visible(win: u64, visible: c_int);
    fn mdv_tab_set_zoom(win: u64, tab: u64, zoom: c_double);
    fn mdv_tab_set_background(win: u64, tab: u64, color: *const c_char);
    fn mdv_tab_focus(win: u64, tab: u64);
    fn mdv_tab_eval(win: u64, tab: u64, script: *const c_char, req: u64, return_string: c_int);
    fn mdv_tab_watch(win: u64, tab: u64, path: *const c_char);
    fn mdv_tab_unwatch(win: u64, tab: u64);

    fn mdv_dialog_open(win: u64, req: u64, dir: *const c_char);
    fn mdv_dialog_folder(win: u64, req: u64, dir: *const c_char);
    fn mdv_dialog_save(
        win: u64,
        req: u64,
        dir: *const c_char,
        name: *const c_char,
        ext: *const c_char,
        title: *const c_char,
    );
    fn mdv_dialog_confirm(
        win: u64,
        req: u64,
        title: *const c_char,
        detail: *const c_char,
        accept: *const c_char,
        reject: *const c_char,
        cancel: *const c_char,
    );
    fn mdv_dialog_alert(win: u64, title: *const c_char, detail: *const c_char);
    fn mdv_open_external(uri: *const c_char);
    fn mdv_show_about(version: *const c_char);
    fn mdv_system_is_dark() -> c_int;
    fn mdv_later(req: u64, ms: c_int);
    fn mdv_app_terminate();
}

fn c_string(value: &str) -> CString {
    // C strings cannot contain NUL bytes; drop any rather than fail the call.
    CString::new(value.replace('\0', "")).unwrap_or_default()
}

pub fn run_app(debug: bool) {
    unsafe { mdv_run_app(debug as c_int) }
}

pub fn set_app_icon(path: &str) {
    let path = c_string(path);
    unsafe { mdv_set_app_icon(path.as_ptr()) }
}

pub fn present(win: u64) {
    unsafe { mdv_window_present(win) }
}

pub fn create_window(win: u64) {
    unsafe { mdv_window_create(win) }
}

pub fn close_window(win: u64) {
    unsafe { mdv_window_close(win) }
}

pub fn window_action(win: u64, action: &str) {
    let action = c_string(action);
    unsafe { mdv_window_action(win, action.as_ptr()) }
}

pub fn window_is_maximized(win: u64) -> bool {
    unsafe { mdv_window_is_maximized(win) != 0 }
}

pub fn window_frame(win: u64) -> Option<[f64; 4]> {
    let mut frame = [0.0; 4];
    let ok = unsafe {
        mdv_window_get_frame(
            win,
            &mut frame[0],
            &mut frame[1],
            &mut frame[2],
            &mut frame[3],
        )
    };
    if ok != 0 {
        Some(frame)
    } else {
        None
    }
}

pub fn window_set_frame(win: u64, frame: [f64; 4]) {
    unsafe { mdv_window_set_frame(win, frame[0], frame[1], frame[2], frame[3]) }
}

pub fn window_set_title(win: u64, title: &str) {
    let title = c_string(title);
    unsafe { mdv_window_set_title(win, title.as_ptr()) }
}

pub fn set_language(locale: &str) {
    let locale = c_string(locale);
    unsafe { mdv_set_language(locale.as_ptr()) }
}

pub fn window_toggle_fullscreen(win: u64) {
    unsafe { mdv_window_toggle_fullscreen(win) }
}

pub fn window_set_doc_state(
    win: u64,
    has_doc: bool,
    has_path: bool,
    dirty: bool,
    save_enabled: bool,
) {
    unsafe {
        mdv_window_set_doc_state(
            win,
            has_doc as c_int,
            has_path as c_int,
            dirty as c_int,
            save_enabled as c_int,
        )
    }
}

pub fn window_sync_mode(win: u64, mode: &str) {
    let mode = c_string(mode);
    unsafe { mdv_window_sync_mode(win, mode.as_ptr()) }
}

pub fn window_set_mode_visible(win: u64, visible: bool) {
    unsafe { mdv_window_set_mode_visible(win, visible as c_int) }
}

pub fn window_apply_theme(win: u64, theme: &str) {
    let theme = c_string(theme);
    unsafe { mdv_window_apply_theme(win, theme.as_ptr()) }
}

pub fn window_set_header_transparent(win: u64, transparent: bool) {
    unsafe { mdv_window_set_header_transparent(win, transparent as c_int) }
}

pub fn tab_create(win: u64, tab: u64, index_uri: &str) {
    let uri = c_string(index_uri);
    unsafe { mdv_tab_create(win, tab, uri.as_ptr()) }
}

pub fn tab_load(win: u64, tab: u64, uri: &str) {
    let uri = c_string(uri);
    unsafe { mdv_tab_load(win, tab, uri.as_ptr()) }
}

pub fn tab_select(win: u64, tab: u64) {
    unsafe { mdv_tab_select(win, tab) }
}

pub fn sidebar_attach(_win: u64, _tab: u64) {}

pub fn sidebar_set_open(_win: u64, _open: bool, _animate: bool) {}

pub fn sidebar_resize_start(_win: u64) {}

pub fn tab_set_bar_visible(win: u64, visible: bool) {
    unsafe { mdv_tab_set_bar_visible(win, visible as c_int) }
}

pub fn tab_set_zoom(win: u64, tab: u64, zoom: f64) {
    unsafe { mdv_tab_set_zoom(win, tab, zoom) }
}

pub fn tab_set_background(win: u64, tab: u64, color: &str) {
    let color = c_string(color);
    unsafe { mdv_tab_set_background(win, tab, color.as_ptr()) }
}

pub fn tab_focus(win: u64, tab: u64) {
    unsafe { mdv_tab_focus(win, tab) }
}

pub fn tab_eval(win: u64, tab: u64, script: &str, request: u64, return_string: bool) {
    let script = c_string(script);
    unsafe { mdv_tab_eval(win, tab, script.as_ptr(), request, return_string as c_int) }
}

pub fn tab_watch(win: u64, tab: u64, path: &str) {
    let path = c_string(path);
    unsafe { mdv_tab_watch(win, tab, path.as_ptr()) }
}

pub fn tab_unwatch(win: u64, tab: u64) {
    unsafe { mdv_tab_unwatch(win, tab) }
}

pub fn dialog_open(win: u64, request: u64, dir: Option<&str>) {
    let dir = dir.map(c_string);
    unsafe {
        mdv_dialog_open(
            win,
            request,
            dir.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
        )
    }
}

pub fn dialog_folder(win: u64, request: u64, dir: Option<&str>) {
    let dir = dir.map(c_string);
    unsafe {
        mdv_dialog_folder(
            win,
            request,
            dir.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
        )
    }
}

pub fn dialog_save(win: u64, request: u64, dir: Option<&str>, name: &str, ext: &str, title: &str) {
    let dir = dir.map(c_string);
    let name = c_string(name);
    let ext = c_string(ext);
    let title = c_string(title);
    unsafe {
        mdv_dialog_save(
            win,
            request,
            dir.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            name.as_ptr(),
            ext.as_ptr(),
            title.as_ptr(),
        )
    }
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
    let title = c_string(title);
    let detail = c_string(detail);
    let accept = c_string(accept);
    let reject = c_string(reject);
    let cancel = c_string(cancel);
    unsafe {
        mdv_dialog_confirm(
            win,
            request,
            title.as_ptr(),
            detail.as_ptr(),
            accept.as_ptr(),
            reject.as_ptr(),
            cancel.as_ptr(),
        )
    }
}

pub fn dialog_alert(win: u64, title: &str, detail: &str) {
    let title = c_string(title);
    let detail = c_string(detail);
    unsafe { mdv_dialog_alert(win, title.as_ptr(), detail.as_ptr()) }
}

pub fn show_about(_win: u64, version: &str) {
    let version = c_string(version);
    unsafe { mdv_show_about(version.as_ptr()) }
}

pub fn open_external(uri: &str) {
    let uri = c_string(uri);
    unsafe { mdv_open_external(uri.as_ptr()) }
}

pub fn system_is_dark() -> bool {
    unsafe { mdv_system_is_dark() != 0 }
}

pub fn app_terminate() {
    unsafe { mdv_app_terminate() }
}

pub fn later(_win: u64, request: u64, ms: u32) {
    unsafe { mdv_later(request, ms as c_int) }
}
