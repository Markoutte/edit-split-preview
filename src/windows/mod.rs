//! Windows front end: Win32 windows and WebView2 in Rust, no C glue.
//!
//! The document model, save pipeline and bridge protocol are shared with macOS
//! in `src/desktop/`. This platform half owns the native windows (title-less
//! Win32 frames with DWM rounded corners), their WebView2 controllers, the
//! native file dialogs, message boxes and the file watchers.

pub(crate) mod backend;
pub(crate) mod dialogs;
pub(crate) mod recents;
pub(crate) mod shell;
pub(crate) mod watch;

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI32, Ordering};

use crate::desktop::app::unregister_window_session;
use crate::desktop::App;
use crate::session;

/// Platform name reported to the web UI (`init({platform})`).
pub(crate) const PLATFORM: &str = "windows";

/// Exit code requested by the smoke test, or -1 when the app should just quit.
static SMOKE_EXIT: AtomicI32 = AtomicI32::new(-1);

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
    /// Deferred shell-level actions run from the message loop, after any
    /// document-model callback has released the app registry borrow.
    static PENDING_NEW_WINDOW: Cell<bool> = const { Cell::new(false) };
    static PENDING_CLOSED: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
    static PENDING_QUIT_REQUEST: Cell<bool> = const { Cell::new(false) };
    static PENDING_QUIT_ADVANCE: Cell<bool> = const { Cell::new(false) };
    static PENDING_CLEAR_QUIT_FLAGS: Cell<bool> = const { Cell::new(false) };
    static QUIT: RefCell<QuitState> = const {
        RefCell::new(QuitState { active: false, in_flight: 0 })
    };
    static QUIT_APPROVED: Cell<bool> = const { Cell::new(false) };
}

pub fn main(cli_paths: Vec<String>, project: Option<PathBuf>) {
    attach_parent_console();
    if shell::debug_enabled() {
        shell::startup_log(&format!(
            "startup exe={:?} cwd={:?} LOCALAPPDATA={:?} APPDATA={:?} override={:?}",
            std::env::current_exe().ok(),
            std::env::current_dir().ok(),
            std::env::var_os("LOCALAPPDATA"),
            std::env::var_os("APPDATA"),
            crate::files::data_dir_override()
        ));
    }
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);
    let smoke = std::env::var("MDVIEW_SMOKE")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);

    shell::init();
    if shell::debug_enabled() {
        shell::startup_log("after shell::init");
    }
    // Files and folders opened from Explorer, or a second launch, join the
    // running workspace window as documents and folder roots.
    let mut forward_paths = cli_paths.clone();
    if let Some(root) = &project {
        forward_paths.push(root.to_string_lossy().into_owned());
    }
    let forwarded = shell::forward_to_existing(&forward_paths);
    if shell::debug_enabled() {
        shell::startup_log(&format!("forward result: {forwarded}"));
    }
    if forwarded {
        return;
    }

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
    let wins = APPS.with(|slot| slot.borrow().keys().copied().collect::<Vec<_>>());
    for win in wins {
        launch_window(win);
    }

    shell::run();
    watch::shutdown();
    shell::teardown();
    APPS.with(|slot| {
        slot.borrow_mut().clear();
    });
    let exit_code = SMOKE_EXIT.load(Ordering::Relaxed);
    if exit_code >= 0 {
        std::process::exit(exit_code);
    }
}

/// `MDVIEW_SMOKE`: print the summary from the shared model, then leave the
/// message loop instead of calling `process::exit` inside a COM callback.
pub(crate) fn finish_smoke(code: i32) {
    SMOKE_EXIT.store(code, Ordering::Relaxed);
    shell::quit();
}

/// A release build has no console of its own. When launched from a terminal
/// (`--version`, `--help`, a smoke test, or debugging) attach to the parent
/// console so `println!`/`eprintln!` land in the terminal instead of nowhere.
fn attach_parent_console() {
    unsafe {
        let _ = windows::Win32::System::Console::AttachConsole(
            windows::Win32::System::Console::ATTACH_PARENT_PROCESS,
        );
    }
}

fn with_app<R>(win: u64, f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APPS.with(|slot| match slot.try_borrow_mut() {
        Ok(mut guard) => guard.get_mut(&win).map(f),
        Err(_) => {
            // A native event arrived while the document model was already
            // borrowed (for example from a nested dialog message loop).
            if std::env::var_os("MDVIEW_DEBUG").is_some() {
                eprintln!("mdview: ignored a re-entrant UI event");
            }
            None
        }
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

/// Launch one window without holding the registry borrow while Win32 and
/// WebView2 create its native window and controller.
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

/// Ask for another top-level window. The actual creation is deferred until the
/// current document-model callback has released the app registry borrow.
pub(crate) fn request_new_window() {
    PENDING_NEW_WINDOW.with(|flag| flag.set(true));
    shell::schedule_pending_actions();
}

/// The native window for `win` was destroyed. Remember it so the app entry and
/// its saved session can be cleaned up after the current callback returns.
pub(crate) fn on_native_window_closed(win: u64) {
    PENDING_CLOSED.with(|slot| slot.borrow_mut().push(win));
    shell::schedule_pending_actions();
}

pub(crate) fn process_pending_actions() {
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
            shell::app_terminate();
        }
    }
    if PENDING_QUIT_ADVANCE.with(|flag| flag.replace(false)) {
        advance_quit();
    }
    if PENDING_NEW_WINDOW.with(|flag| flag.replace(false)) {
        open_new_window();
    }
    let closed = PENDING_CLOSED.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    for win in closed {
        let others = APPS.with(|slot| slot.borrow().len().saturating_sub(1));
        APPS.with(|slot| {
            if let Ok(mut apps) = slot.try_borrow_mut() {
                apps.remove(&win);
            }
        });
        if others > 0 {
            unregister_window_session(win);
        }
    }
}

/* ------------------------------------------------------------------------- *
 * Quit coordination
 * ------------------------------------------------------------------------- */

fn any_quit_blocked() -> bool {
    APPS.with(|slot| slot.borrow().values().any(|app| app.quit_blocked()))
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
            shell::app_terminate();
        }
        PromptOutcome::Blocked => quit_cancelled(),
    }
}

pub(crate) fn quit_window_ready(_win: u64) {
    QUIT.with(|state| {
        let mut state = state.borrow_mut();
        if state.active {
            state.in_flight = 0;
        }
    });
    PENDING_QUIT_ADVANCE.with(|flag| flag.set(true));
    shell::schedule_pending_actions();
}

pub(crate) fn request_quit_from_web() {
    PENDING_QUIT_REQUEST.with(|flag| flag.set(true));
    shell::schedule_pending_actions();
}

pub(crate) fn quit_cancelled() {
    QUIT.with(|state| {
        let mut state = state.borrow_mut();
        state.active = false;
        state.in_flight = 0;
    });
    PENDING_CLEAR_QUIT_FLAGS.with(|flag| flag.set(true));
    shell::schedule_pending_actions();
}

fn open_new_window() {
    let win = NEXT_WINDOW.with(|slot| {
        let value = slot.get();
        slot.set(value + 1);
        value
    });
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);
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

/// Run an application callback without letting a panic unwind into Win32 or
/// the WebView2 COM callbacks. A panic across that boundary aborts the process,
/// which is a poor failure mode for a GUI app.
fn event<R>(win: u64, fallback: R, f: impl FnOnce(&mut App) -> R) -> R {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| with_app(win, f))) {
        Ok(Some(value)) => value,
        Ok(None) => fallback,
        Err(_) => {
            eprintln!("mdview: internal error in a native shell callback");
            fallback
        }
    }
}

/* ------------------------------------------------------------------------- *
 * Events from the shell
 * ------------------------------------------------------------------------- */

pub(crate) fn on_tab_ready(win: u64, tab: u64) {
    event(win, (), |app| app.on_tab_ready(win, tab));
}

pub(crate) fn on_tab_failed(win: u64, tab: u64, message: &str) {
    event(win, (), |app| app.on_tab_failed(win, tab, message));
}

pub(crate) fn on_bridge(win: u64, tab: u64, json: &str) {
    event(win, (), |app| app.on_bridge(win, tab, json));
}

pub(crate) fn on_js_result(request: u64, value: Option<String>) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        with_request_app(request, |app| app.on_js_result(request, value))
    }));
}

pub(crate) fn on_dialog_path(request: u64, path: Option<PathBuf>) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        with_request_app(request, |app| app.on_dialog_path(request, path))
    }));
}

pub(crate) fn on_dialog_answer(request: u64, answer: i32) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        with_request_app(request, |app| app.on_dialog_answer(request, answer))
    }));
}

pub(crate) fn on_command(win: u64, tab: u64, command: i32) {
    event(win, (), |app| app.on_command(win, tab, command));
}

pub(crate) fn on_file_changed(win: u64, tab: u64) {
    event(win, (), |app| app.on_file_changed(win, tab));
}

pub(crate) fn on_window_should_close(win: u64) {
    event(win, (), |app| app.on_window_should_close(win));
}

pub(crate) fn on_timer(request: u64) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        with_request_app(request, |app| app.on_timer(request))
    }));
}

pub(crate) fn on_system_theme_changed(dark: bool) {
    APPS.with(|slot| {
        if let Ok(mut apps) = slot.try_borrow_mut() {
            for app in apps.values_mut() {
                app.on_system_theme_changed(dark as i32);
            }
        }
    });
}

/// Open documents passed by the shell: drag and drop, a second launch, or a
/// file association started before the window existed.
pub(crate) fn on_open_paths(win: u64, paths: Vec<PathBuf>) {
    event(win, (), |app| {
        for path in paths {
            app.open_path(path);
        }
    });
}

/// A URI the page asked the system to handle, or a navigation the page tried
/// to make on its own. Local documents open in a tab; anything else goes to the
/// default browser or mail client.
pub(crate) fn on_open_uri(win: u64, uri: &str) {
    event(win, (), |app| app.open_uri(uri));
}
