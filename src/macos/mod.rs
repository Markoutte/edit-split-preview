//! macOS front end: the Rust half of the AppKit/WKWebView shell.
//!
//! `shell.m` owns native windows and web views and calls back into these
//! functions; the document model, save pipeline and WebKit bridge protocol are
//! shared with the Windows shell in `src/desktop/`.
//!
//! Each window has its own `App`, its own logical tab list and its own folder
//! roots. The registry below routes native callbacks to the right window and
//! keeps the per-window workspaces in the shared session file.

pub(crate) mod backend;
pub(crate) mod recents;

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::ffi::CStr;
use std::os::raw::c_char;

use crate::desktop::app::unregister_window_session;
use crate::desktop::App;
use crate::session;

/// Platform name reported to the web UI (`init({platform})`).
pub(crate) const PLATFORM: &str = "macos";

#[derive(Clone, Copy)]
struct QuitState {
    active: bool,
    in_flight: u64,
}

enum PromptOutcome {
    Prompted(u64),
    AllClean,
    Blocked,
}

thread_local! {
    static APPS: RefCell<BTreeMap<u64, App>> = const { RefCell::new(BTreeMap::new()) };
    static NEXT_WINDOW: Cell<u64> = const { Cell::new(1) };
    /// Internal wake-up timers use ids far above the shared JavaScript/dialog
    /// request sequence, so they never collide with an app callback.
    static NEXT_INTERNAL_REQUEST: Cell<u64> = const { Cell::new(1 << 62) };
    static DEBUG: Cell<bool> = const { Cell::new(false) };

    // App callbacks run while the registry is borrowed. Anything that needs to
    // look at or create other windows is queued here and processed after the
    // callback returns, by an internal timer.
    static PENDING_NEW_WINDOW: Cell<bool> = const { Cell::new(false) };
    static PENDING_QUIT_REQUEST: Cell<bool> = const { Cell::new(false) };
    static PENDING_QUIT_ADVANCE: Cell<bool> = const { Cell::new(false) };
    static PENDING_CLEAR_QUIT_FLAGS: Cell<bool> = const { Cell::new(false) };
    static PENDING_CLOSED: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };

    static QUIT: RefCell<QuitState> = const {
        RefCell::new(QuitState { active: false, in_flight: 0 })
    };
    static QUIT_APPROVED: Cell<bool> = const { Cell::new(false) };
}

pub fn main(cli_paths: Vec<String>, project: Option<std::path::PathBuf>) {
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);
    let smoke = std::env::var("MDVIEW_SMOKE")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);
    DEBUG.with(|flag| flag.set(debug));

    // Restore one App per saved window. The first window receives any file or
    // folder arguments from a cold launch, so saved windows are never replaced.
    let assets = crate::assets_dir();
    let workspaces = session::load_windows();
    let workspaces = if workspaces.is_empty() {
        vec![session::Session::default()]
    } else {
        workspaces
    };
    let window_count = workspaces.len();
    let mut first_arguments = Some((cli_paths, project));
    let mut apps = BTreeMap::new();
    for (index, workspace) in workspaces.into_iter().enumerate() {
        let win = index as u64 + 1;
        let (paths, project) = if index == 0 {
            first_arguments
                .take()
                .unwrap_or_else(|| (Vec::new(), None))
        } else {
            (Vec::new(), None)
        };
        let mut app = App::new(assets.clone(), debug, paths, smoke, project);
        app.set_window(win);
        app.set_initial_session(workspace);
        apps.insert(win, app);
    }
    APPS.with(|slot| *slot.borrow_mut() = apps);
    NEXT_WINDOW.with(|slot| slot.set(window_count as u64 + 1));
    // Register every loaded workspace before any window starts, so an early
    // save from window 1 cannot replace the other saved windows with empties.
    APPS.with(|slot| {
        let apps = slot.borrow();
        for app in apps.values() {
            app.register_initial_session();
        }
    });

    if debug {
        eprintln!(
            "mdview: restoring {} window{}",
            window_count,
            if window_count == 1 { "" } else { "s" }
        );
    }
    backend::run_app(debug);
}

/* ------------------------------------------------------------------------- *
 * Registry helpers
 * ------------------------------------------------------------------------- */

fn with_app<R>(win: u64, f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APPS.with(|slot| {
        let mut apps = slot.try_borrow_mut().ok()?;
        apps.get_mut(&win).map(f)
    })
}

/// Route a request that does not carry a window id (JavaScript results, dialog
/// answers, timers) by finding the window that owns it.
fn with_request_app<R>(request: u64, f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APPS.with(|slot| {
        let mut apps = slot.try_borrow_mut().ok()?;
        let win = apps
            .iter()
            .find(|(_, app)| app.handles_request(request))
            .map(|(win, _)| *win)?;
        apps.get_mut(&win).map(f)
    })
}

fn with_window_or_first<R>(win: u64, f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APPS.with(|slot| {
        let mut apps = slot.try_borrow_mut().ok()?;
        let id = if win != 0 && apps.contains_key(&win) {
            win
        } else {
            *apps.keys().next()?
        };
        apps.get_mut(&id).map(f)
    })
}

/// Launch one window without holding the registry borrow while AppKit creates
/// its native window and WebView.
fn launch_window(win: u64) {
    let app = APPS.with(|slot| {
        slot.try_borrow_mut()
            .ok()
            .and_then(|mut apps| apps.remove(&win))
    });
    if let Some(mut app) = app {
        app.launch();
        APPS.with(|slot| {
            if let Ok(mut apps) = slot.try_borrow_mut() {
                apps.insert(win, app);
            }
        });
    }
}

fn launch_all() {
    let wins = APPS.with(|slot| slot.borrow().keys().copied().collect::<Vec<_>>());
    for win in wins {
        launch_window(win);
    }
}

fn schedule_internal_timer() {
    let request = NEXT_INTERNAL_REQUEST.with(|slot| {
        let value = slot.get();
        slot.set(value + 1);
        value
    });
    backend::later(0, request, 0);
}

/// Deferred work runs here, after the callback that requested it has released
/// the app registry borrow.
fn process_pending_actions() {
    if PENDING_CLEAR_QUIT_FLAGS.with(|flag| flag.replace(false)) {
        APPS.with(|slot| {
            if let Ok(mut apps) = slot.try_borrow_mut() {
                for app in apps.values_mut() {
                    app.clear_quit_flags();
                }
            }
        });
    }
    if PENDING_QUIT_REQUEST.with(|flag| flag.replace(false)) {
        if quit_request_now() == 1 {
            backend::app_terminate();
        }
    }
    if PENDING_QUIT_ADVANCE.with(|flag| flag.replace(false)) {
        advance_quit();
    }
    if PENDING_NEW_WINDOW.with(|flag| flag.replace(false)) {
        open_new_window();
    }
    let closed = PENDING_CLOSED.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    if !closed.is_empty() {
        APPS.with(|slot| {
            if let Ok(mut apps) = slot.try_borrow_mut() {
                for win in closed {
                    apps.remove(&win);
                }
            }
        });
    }

    let more = PENDING_NEW_WINDOW.with(|flag| flag.get())
        || PENDING_QUIT_REQUEST.with(|flag| flag.get())
        || PENDING_QUIT_ADVANCE.with(|flag| flag.get())
        || PENDING_CLEAR_QUIT_FLAGS.with(|flag| flag.get())
        || PENDING_CLOSED.with(|slot| !slot.borrow().is_empty());
    if more {
        schedule_internal_timer();
    }
}

/// Ask for a second (or further) window. Called from an App callback, so the
/// actual window creation is deferred until the registry borrow is released.
pub fn request_new_window() {
    PENDING_NEW_WINDOW.with(|flag| flag.set(true));
    schedule_internal_timer();
}

fn open_new_window() {
    let win = NEXT_WINDOW.with(|slot| {
        let value = slot.get();
        slot.set(value + 1);
        value
    });
    let debug = DEBUG.with(|flag| flag.get());
    let mut app = App::new(crate::assets_dir(), debug, Vec::new(), false, None);
    app.set_window(win);
    app.set_initial_session(session::Session::default());
    app.register_initial_session();
    APPS.with(|slot| {
        if let Ok(mut apps) = slot.try_borrow_mut() {
            apps.insert(win, app);
        }
    });
    if debug {
        eprintln!("mdview: opening new window {win}");
    }
    launch_window(win);
}

/* ------------------------------------------------------------------------- *
 * Quit coordination
 * ------------------------------------------------------------------------- */

fn any_quit_blocked() -> bool {
    APPS.with(|slot| {
        slot.borrow()
            .values()
            .any(|app| app.quit_blocked())
    })
}

fn any_dirty() -> bool {
    APPS.with(|slot| {
        slot.borrow()
            .values()
            .any(|app| app.has_dirty_documents())
    })
}

fn prepare_quit() {
    APPS.with(|slot| {
        if let Ok(apps) = slot.try_borrow() {
            for app in apps.values() {
                app.persist_session();
            }
        }
    });
    QUIT_APPROVED.with(|flag| flag.set(true));
}

fn prompt_next_quit_window() -> PromptOutcome {
    APPS.with(|slot| {
        let mut apps = match slot.try_borrow_mut() {
            Ok(apps) => apps,
            Err(_) => return PromptOutcome::Blocked,
        };
        let Some(win) = apps
            .iter()
            .find(|(_, app)| app.has_dirty_documents())
            .map(|(win, _)| *win)
        else {
            return PromptOutcome::AllClean;
        };
        let Some(app) = apps.get_mut(&win) else {
            return PromptOutcome::AllClean;
        };
        if app.quit_blocked() {
            return PromptOutcome::Blocked;
        }
        match app.request_quit() {
            0 => PromptOutcome::Prompted(win),
            1 => PromptOutcome::AllClean,
            _ => PromptOutcome::Blocked,
        }
    })
}

/// Native and deferred web quit entry point. Returns the same 1/0/-1 contract
/// as `App::request_quit`, but examines every window.
fn quit_request_now() -> i32 {
    if QUIT_APPROVED.with(|flag| flag.get()) {
        return 1;
    }
    if QUIT.with(|state| state.borrow().active) {
        return 0;
    }
    if any_quit_blocked() {
        return -1;
    }
    if !any_dirty() {
        prepare_quit();
        return 1;
    }
    QUIT.with(|state| {
        let mut state = state.borrow_mut();
        state.active = true;
        state.in_flight = 0;
    });
    match prompt_next_quit_window() {
        PromptOutcome::Prompted(win) => {
            QUIT.with(|state| state.borrow_mut().in_flight = win);
            0
        }
        PromptOutcome::AllClean => {
            prepare_quit();
            1
        }
        PromptOutcome::Blocked => {
            QUIT.with(|state| {
                let mut state = state.borrow_mut();
                state.active = false;
                state.in_flight = 0;
            });
            -1
        }
    }
}

fn advance_quit() {
    if !QUIT.with(|state| state.borrow().active) {
        return;
    }
    match prompt_next_quit_window() {
        PromptOutcome::Prompted(win) => {
            QUIT.with(|state| state.borrow_mut().in_flight = win);
        }
        PromptOutcome::AllClean => {
            prepare_quit();
            backend::app_terminate();
        }
        PromptOutcome::Blocked => quit_cancelled(),
    }
}

/// Called by a window after it finished saving/discarding its documents during
/// an app quit. The next window is prompted after this callback returns.
pub fn quit_window_ready(_win: u64) {
    QUIT.with(|state| {
        let mut state = state.borrow_mut();
        if state.active {
            state.in_flight = 0;
        }
    });
    PENDING_QUIT_ADVANCE.with(|flag| flag.set(true));
    schedule_internal_timer();
}

/// Web UI quit (Ctrl+Q fallback): start the same coordinated quit through the
/// deferred path, since the bridge callback holds the registry borrow.
pub fn request_quit_from_web() {
    PENDING_QUIT_REQUEST.with(|flag| flag.set(true));
    schedule_internal_timer();
}

pub fn quit_cancelled() {
    QUIT.with(|state| {
        let mut state = state.borrow_mut();
        state.active = false;
        state.in_flight = 0;
    });
    PENDING_CLEAR_QUIT_FLAGS.with(|flag| flag.set(true));
    schedule_internal_timer();
}

/* ------------------------------------------------------------------------- *
 * Native callbacks
 * ------------------------------------------------------------------------- */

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

#[no_mangle]
pub extern "C" fn mdv_rust_launch() {
    shell_entry((), || launch_all());
}

#[no_mangle]
pub extern "C" fn mdv_rust_open_uri(win: u64, uri: *const c_char) {
    shell_entry((), || {
        if let Some(uri) = unsafe { text(uri) } {
            let _ = with_window_or_first(win, |app| app.open_uri(&uri));
        }
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_ready(win: u64, tab: u64) {
    shell_entry((), || {
        let _ = with_app(win, |app| app.on_tab_ready(win, tab));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_failed(win: u64, tab: u64, message: *const c_char) {
    shell_entry((), || {
        let message = unsafe { text(message) }.unwrap_or_else(|| "Unknown error".to_string());
        let _ = with_app(win, |app| app.on_tab_failed(win, tab, &message));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_move(win: u64, tab: u64, index: u32) {
    shell_entry((), || {
        let _ = with_app(win, |app| app.on_tab_move(win, tab, index as usize));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_tab_set_pinned(win: u64, tab: u64, pinned: i32) {
    shell_entry((), || {
        let _ = with_app(win, |app| app.on_tab_set_pinned(win, tab, pinned != 0));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_bridge(win: u64, tab: u64, json: *const c_char) {
    shell_entry((), || {
        if let Some(json) = unsafe { text(json) } {
            let _ = with_app(win, |app| app.on_bridge(win, tab, &json));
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
        let _ = with_request_app(req, |app| app.on_js_result(req, value));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_dialog_path(req: u64, path: *const c_char) {
    shell_entry((), || {
        let path = unsafe { text(path) }.map(std::path::PathBuf::from);
        let _ = with_request_app(req, |app| app.on_dialog_path(req, path));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_dialog_answer(req: u64, answer: i32) {
    shell_entry((), || {
        let _ = with_request_app(req, |app| app.on_dialog_answer(req, answer));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_command(win: u64, tab: u64, command: i32) {
    shell_entry((), || {
        let _ = with_app(win, |app| app.on_command(win, tab, command));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_file_changed(win: u64, tab: u64) {
    shell_entry((), || {
        let _ = with_app(win, |app| app.on_file_changed(win, tab));
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_window_should_close(win: u64) {
    shell_entry((), || {
        let _ = with_app(win, |app| app.on_window_should_close(win));
    });
}

/// The native window has closed. The session loses it immediately (so closing
/// the last window cannot restore it later), while the App object itself is
/// dropped after the current callback releases the registry borrow.
#[no_mangle]
pub extern "C" fn mdv_rust_window_closed(win: u64) {
    shell_entry((), || {
        if QUIT_APPROVED.with(|flag| flag.get()) {
            return;
        }
        unregister_window_session(win);
        PENDING_CLOSED.with(|slot| slot.borrow_mut().push(win));
        schedule_internal_timer();
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_quit_request() -> i32 {
    shell_entry(-1, quit_request_now)
}

#[no_mangle]
pub extern "C" fn mdv_rust_timer(req: u64) {
    shell_entry((), || {
        let _ = with_request_app(req, |app| app.on_timer(req));
        process_pending_actions();
    });
}

#[no_mangle]
pub extern "C" fn mdv_rust_system_theme_changed(dark: i32) {
    shell_entry((), || {
        APPS.with(|slot| {
            if let Ok(mut apps) = slot.try_borrow_mut() {
                for app in apps.values_mut() {
                    app.on_system_theme_changed(dark);
                }
            }
        });
    });
}
