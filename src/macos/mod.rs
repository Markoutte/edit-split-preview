//! macOS front end: the Rust half of the AppKit/WKWebView shell.
//!
//! `shell.m` owns the native window and web views and calls back into these
//! functions; the document model, save pipeline and WebKit bridge protocol are
//! shared with the Windows shell in `src/desktop/`.

pub(crate) mod backend;
pub(crate) mod recents;

use std::cell::RefCell;
use std::ffi::CStr;
use std::os::raw::c_char;

use crate::desktop::App;

/// Platform name reported to the web UI (`init({platform})`).
pub(crate) const PLATFORM: &str = "macos";

thread_local! {
    static APP: RefCell<Option<App>> = const { RefCell::new(None) };
}

pub fn main(cli_paths: Vec<String>, project: Option<std::path::PathBuf>) {
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);
    let smoke = std::env::var("MDVIEW_SMOKE")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);

    let app = App::new(crate::assets_dir(), debug, cli_paths, smoke, project);
    APP.with(|slot| {
        *slot.borrow_mut() = Some(app);
    });

    backend::run_app(debug);
}

fn with_app<R>(f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APP.with(|slot| slot.borrow_mut().as_mut().map(f))
}

/// Run an Objective-C callback without letting a Rust panic unwind into AppKit.
/// A panic across the FFI boundary aborts the whole process, which is a poor
/// failure mode for a GUI app; report it and keep running instead.
fn shell_entry<R>(fallback: R, f: impl FnOnce() -> R) -> R {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("mdview: internal error in a native shell callback");
            fallback
        }
    }
}

/// Read a UTF-8 string argument; NULL becomes `None`.
unsafe fn text(pointer: *const c_char) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    Some(CStr::from_ptr(pointer).to_string_lossy().into_owned())
}

/// Translate an English native-UI key for Objective-C callers. Writes a
/// NUL-terminated UTF-8 string into `out` and returns its byte length.
#[no_mangle]
pub extern "C" fn mdv_rust_translate(key: *const c_char, out: *mut c_char, out_len: usize) -> usize {
    if key.is_null() || out.is_null() || out_len == 0 {
        return 0;
    }
    let key = unsafe { CStr::from_ptr(key) }.to_string_lossy();
    let value = crate::i18n::tr_owned(&key);
    let bytes = value.as_bytes();
    let copy = bytes.len().min(out_len - 1);
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out as *mut u8, copy);
        *out.add(copy) = 0;
    }
    copy
}

/* ------------------------------------------------------------------------- *
 * Callbacks from shell.m
 * ------------------------------------------------------------------------- */

#[no_mangle]
pub extern "C" fn mdv_rust_launch() {
    shell_entry((), || {
        let _ = with_app(|app| app.launch());
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_open_uri(uri: *const c_char) {
    shell_entry((), || {
        let uri = unsafe { text(uri) };
        if let Some(uri) = uri {
            with_app(|app| app.open_uri(&uri));
        }
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_ready(win: u64, tab: u64) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_tab_ready(win, tab));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_failed(win: u64, tab: u64, message: *const c_char) {
    shell_entry((), || {
        let message = unsafe { text(message) }.unwrap_or_else(|| "Unknown error".to_string());
        with_app(|app| app.on_tab_failed(win, tab, &message));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_move(win: u64, tab: u64, index: u32) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_tab_move(win, tab, index as usize));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_set_pinned(win: u64, tab: u64, pinned: i32) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_tab_set_pinned(win, tab, pinned != 0));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_bridge(win: u64, tab: u64, json: *const c_char) {
    shell_entry((), || {
        let json = unsafe { text(json) };
        if let Some(json) = json {
            with_app(|app| app.on_bridge(win, tab, &json));
        }
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_js_result(req: u64, value: *const c_char, ok: i32) {
    shell_entry((), || {
        let value = if ok == 0 {
            None
        } else {
            unsafe { text(value) }
        };
        with_app(|app| app.on_js_result(req, value));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_dialog_path(req: u64, path: *const c_char) {
    shell_entry((), || {
        let path = unsafe { text(path) }.map(std::path::PathBuf::from);
        with_app(|app| app.on_dialog_path(req, path));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_dialog_answer(req: u64, answer: i32) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_dialog_answer(req, answer));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_command(win: u64, tab: u64, command: i32) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_command(win, tab, command));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_file_changed(win: u64, tab: u64) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_file_changed(win, tab));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_window_should_close(win: u64) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_window_should_close(win));
    });
}

/// Returns 1 when the app may quit immediately, 0 when Rust opened a save or
/// discard prompt and will call `mdv_app_terminate` again once the documents are
/// safe, and -1 when quitting must be cancelled.
#[no_mangle]
pub extern "C" fn mdv_rust_quit_request() -> i32 {
    shell_entry(-1, || with_app(|app| app.request_quit()).unwrap_or(-1))
}

#[no_mangle]
pub extern "C" fn mdv_rust_timer(req: u64) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_timer(req));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_system_theme_changed(dark: i32) {
    shell_entry((), || {
        let _ = with_app(|app| app.on_system_theme_changed(dark));
    });
}
