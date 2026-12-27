//! Windows front end: Win32 window and WebView2 in Rust, no C glue.
//!
//! The document model, save pipeline and bridge protocol are shared with macOS
//! in `src/desktop/`. This platform half owns the native window (a title-less
//! Win32 frame with DWM rounded corners), its WebView2 controller, the native
//! file dialogs, message boxes and the file watchers.

pub(crate) mod backend;
pub(crate) mod dialogs;
pub(crate) mod recents;
pub(crate) mod shell;
pub(crate) mod watch;

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI32, Ordering};

use crate::desktop::App;

/// Platform name reported to the web UI (`init({platform})`).
pub(crate) const PLATFORM: &str = "windows";

/// Exit code requested by the smoke test, or -1 when the app should just quit.
static SMOKE_EXIT: AtomicI32 = AtomicI32::new(-1);

thread_local! {
    static APP: RefCell<Option<App>> = const { RefCell::new(None) };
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

    let app = App::new(crate::assets_dir(), debug, cli_paths, smoke, project);
    APP.with(|slot| {
        *slot.borrow_mut() = Some(app);
    });

    let _ = with_app(|app| app.launch());
    shell::run();
    watch::shutdown();
    shell::teardown();
    APP.with(|slot| {
        let _ = slot.borrow_mut().take();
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

fn with_app<R>(f: impl FnOnce(&mut App) -> R) -> Option<R> {
    APP.with(|slot| match slot.try_borrow_mut() {
        Ok(mut guard) => guard.as_mut().map(f),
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

/// Run an application callback without letting a panic unwind into Win32 or
/// the WebView2 COM callbacks. A panic across that boundary aborts the process,
/// which is a poor failure mode for a GUI app.
fn event<R>(fallback: R, f: impl FnOnce(&mut App) -> R) -> R {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| with_app(f))) {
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
    event((), |app| app.on_tab_ready(win, tab));
}

pub(crate) fn on_tab_failed(win: u64, tab: u64, message: &str) {
    event((), |app| app.on_tab_failed(win, tab, message));
}

pub(crate) fn on_bridge(win: u64, tab: u64, json: &str) {
    event((), |app| app.on_bridge(win, tab, json));
}

pub(crate) fn on_js_result(request: u64, value: Option<String>) {
    event((), |app| app.on_js_result(request, value));
}

pub(crate) fn on_dialog_path(request: u64, path: Option<PathBuf>) {
    event((), |app| app.on_dialog_path(request, path));
}

pub(crate) fn on_dialog_answer(request: u64, answer: i32) {
    event((), |app| app.on_dialog_answer(request, answer));
}

pub(crate) fn on_command(win: u64, tab: u64, command: i32) {
    event((), |app| app.on_command(win, tab, command));
}

pub(crate) fn on_file_changed(win: u64, tab: u64) {
    event((), |app| app.on_file_changed(win, tab));
}

pub(crate) fn on_window_should_close(win: u64) {
    event((), |app| app.on_window_should_close(win));
}

pub(crate) fn on_timer(request: u64) {
    event((), |app| app.on_timer(request));
}

pub(crate) fn on_system_theme_changed(dark: bool) {
    event((), |app| app.on_system_theme_changed(dark as i32));
}

/// Open documents passed by the shell: drag and drop, a second launch, or a
/// file association started before the window existed.
pub(crate) fn on_open_paths(paths: Vec<PathBuf>) {
    event((), |app| {
        for path in paths {
            app.open_path(path);
        }
    });
}

/// A URI the page asked the system to handle, or a navigation the page tried
/// to make on its own. Local documents open in a tab; anything else goes to the
/// default browser or mail client.
pub(crate) fn on_open_uri(uri: &str) {
    event((), |app| app.open_uri(uri));
}
