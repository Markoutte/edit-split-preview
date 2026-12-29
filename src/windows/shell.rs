//! Win32 window and WebView2 host for ESP.
//!
//! One title-less top-level window (native resize borders, no caption) hosts
//! one WebView2 controller per document tab. The page reserves the header
//! height from the shared model and scrolls its content under a translucent
//! header, so the window itself draws no chrome.
//!
//! Everything here runs on the UI thread. WebView2 callbacks arrive through the
//! message loop, never inline from a call that the document model is making,
//! which keeps the `RefCell` in `mod.rs` free of re-entrant borrows.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::ffi::c_void;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::time::Instant;

use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    take_pwstr, CoreWebView2EnvironmentOptions, CreateCoreWebView2ControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, ExecuteScriptCompletedHandler,
    NavigationCompletedEventHandler, NavigationStartingEventHandler,
    NewWindowRequestedEventHandler, PermissionRequestedEventHandler,
    WebMessageReceivedEventHandler,
};
use windows::core::{w, Interface, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    GetLastError, SetLastError, COLORREF, ERROR_ALREADY_EXISTS, ERROR_SUCCESS, HINSTANCE, HMODULE,
    HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
};
use windows::Win32::Graphics::Gdi::{
    CreateSolidBrush, DeleteObject, GetMonitorInfoW, InvalidateRect, MonitorFromWindow,
    ScreenToClient, HBRUSH, HGDIOBJ, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::System::Threading::{AttachThreadInput, CreateMutexW, GetCurrentThreadId};
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture};
use windows::Win32::UI::Shell::{
    DragAcceptFiles, DragFinish, DragQueryFileW, SetCurrentProcessExplicitAppUserModelID,
    ShellExecuteW, HDROP,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::files;
use crate::windows::{dialogs, on_js_result, on_open_uri, watch};

const WINDOW_CLASS: PCWSTR = w!("ESP.Mdview.MainWindow");
const WINDOW_TITLE: PCWSTR = w!("ESP");
const APP_USER_MODEL_ID: PCWSTR = w!("io.mdtool.MarkdownViewer");

/// Build a NUL-terminated UTF-16 string for Win32 menu APIs.
fn wide(value: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt as _;
    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// Posted to the window when a native dialog can run outside the document model.
const MSG_RUN_DIALOG: u32 = 1;
/// Posted by the file watcher (`watch.rs`) when a watched folder changed.
pub(crate) const MSG_FILE_CHANGED: u32 = 2;
/// Posted when a script result is ready; delivered outside any model borrow.
const MSG_JS_RESULT: u32 = 3;
/// Posted after a callback that requested a new window or closed a window.
const MSG_PENDING_ACTIONS: u32 = 4;

static CLASS_REGISTERED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// The width of the native resize border kept on the left, right and bottom.
/// The top edge is flush so the header sits at the very top of the window.
const FRAME_THICKNESS: i32 = 4;

/// Logical width of the persistent workspace sidebar, matching the CSS width.
const SIDEBAR_WIDTH: f64 = 260.0;
/// Reserved Win32 timer id used to animate the sidebar bounds.
const SIDEBAR_TIMER_ID: usize = 0xEF01;

thread_local! {
    static SHELLS: std::cell::RefCell<BTreeMap<u64, Shell>> =
        const { std::cell::RefCell::new(BTreeMap::new()) };
    /// One WebView2 environment and profile is shared by every workspace
    /// window in the process.
    static WEBVIEW_ENVIRONMENT: std::cell::RefCell<Option<ICoreWebView2Environment>> =
        const { std::cell::RefCell::new(None) };
    static WEBVIEW_ENVIRONMENT_PENDING: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
}

fn with_shell<R>(win: u64, f: impl FnOnce(&mut Shell) -> R) -> Option<R> {
    SHELLS.with(|slot| {
        slot.try_borrow_mut()
            .ok()
            .and_then(|mut shells| shells.get_mut(&win).map(f))
    })
}

fn with_shell_hwnd<R>(hwnd: HWND, f: impl FnOnce(&mut Shell) -> R) -> Option<R> {
    SHELLS.with(|slot| {
        let mut shells = slot.try_borrow_mut().ok()?;
        let shell = shells.values_mut().find(|shell| shell.hwnd == hwnd)?;
        Some(f(shell))
    })
}

fn shell_win_for_hwnd(hwnd: HWND) -> Option<u64> {
    SHELLS.with(|slot| {
        slot.try_borrow()
            .ok()?
            .iter()
            .find(|(_, shell)| shell.hwnd == hwnd)
            .map(|(win, _)| *win)
    })
}

pub fn schedule_pending_actions() {
    let hwnd = SHELLS.with(|slot| {
        slot.try_borrow()
            .ok()
            .and_then(|shells| shells.values().next().map(|shell| shell.hwnd))
    });
    if let Some(hwnd) = hwnd {
        unsafe {
            let _ = PostMessageW(
                Some(hwnd),
                WM_APP + MSG_PENDING_ACTIONS,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }
}

#[derive(Clone)]
struct TabConfig {
    uri: String,
    zoom: f64,
    background: COREWEBVIEW2_COLOR,
}

struct TabView {
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
}

pub struct Shell {
    hwnd: HWND,
    environment: Option<ICoreWebView2Environment>,
    pending: BTreeMap<u64, TabConfig>,
    tabs: BTreeMap<u64, TabView>,
    active: u64,
    sidebar_view: Option<u64>,
    sidebar_width: f64,
    sidebar_target: f64,
    sidebar_preferred: f64,
    sidebar_anim_from: f64,
    sidebar_anim_start: Option<Instant>,
    sidebar_resizing: bool,
    dialogs: VecDeque<dialogs::Dialog>,
    js_results: VecDeque<(u64, Option<String>)>,
    timers: HashMap<usize, u64>,
    next_timer: usize,
    dark: bool,
    maximized: bool,
    fullscreen: Option<(WINDOWPLACEMENT, WINDOW_STYLE)>,
    icon: Option<HICON>,
    brush: Option<HBRUSH>,
    debug: bool,
    dpi: u32,
    geometry_generation: u64,
    in_size_move: bool,
}

#[derive(Clone, Copy)]
struct WindowGeometrySnapshot {
    rect: RECT,
    maximized: bool,
    fullscreen: bool,
    generation: u64,
}

impl WindowGeometrySnapshot {
    fn capture(win: u64, hwnd: HWND) -> Option<Self> {
        unsafe {
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                return None;
            }
            let (fullscreen, generation) =
                with_shell(win, |shell| (shell.fullscreen.is_some(), shell.geometry_generation))?;
            Some(Self {
                rect,
                maximized: IsZoomed(hwnd).as_bool(),
                fullscreen,
                generation,
            })
        }
    }

    fn restore(self, win: u64, hwnd: HWND) {
        if self.fullscreen {
            return;
        }
        let shell_state = with_shell(win, |shell| {
            (
                shell.fullscreen.is_some(),
                shell.geometry_generation,
                shell.in_size_move,
            )
        });
        let Some((fullscreen, generation, in_size_move)) = shell_state else {
            return;
        };
        if fullscreen || in_size_move || generation != self.generation {
            return;
        }
        unsafe {
            let maximized = IsZoomed(hwnd).as_bool();
            if maximized != self.maximized {
                let _ = ShowWindow(
                    hwnd,
                    if self.maximized {
                        SW_MAXIMIZE
                    } else {
                        SW_RESTORE
                    },
                );
                if !self.maximized {
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        self.rect.left,
                        self.rect.top,
                        self.rect.right - self.rect.left,
                        self.rect.bottom - self.rect.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
                return;
            }
            if self.maximized {
                return;
            }
            let mut current = RECT::default();
            if GetWindowRect(hwnd, &mut current).is_err() {
                return;
            }
            if current.left == self.rect.left
                && current.top == self.rect.top
                && current.right == self.rect.right
                && current.bottom == self.rect.bottom
            {
                return;
            }
            debug_log("restoring window geometry after new WebView2 controller");
            let _ = SetWindowPos(
                hwnd,
                None,
                self.rect.left,
                self.rect.top,
                self.rect.right - self.rect.left,
                self.rect.bottom - self.rect.top,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

/* ------------------------------------------------------------------------- *
 * Startup
 * ------------------------------------------------------------------------- */

pub fn init() {
    unsafe {
        let result = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let aware = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let context = windows::Win32::UI::HiDpi::GetThreadDpiAwarenessContext();
        let awareness = windows::Win32::UI::HiDpi::GetAwarenessFromDpiAwarenessContext(context);
        debug_log(&format!(
            "init: com={result:?} aware={aware:?} awareness={awareness:?}"
        ));
        if result.is_err() {
            debug_log(&format!(
                "COM is already initialised with another model: {result:?}"
            ));
        }
        let _ = SetCurrentProcessExplicitAppUserModelID(APP_USER_MODEL_ID);
    }
}

/// The native window handle, for modules that post messages to the UI thread.
pub(crate) fn hwnd_handle(win: u64) -> Option<HWND> {
    with_shell(win, |shell| shell.hwnd)
}

/// Append a line to `<data dir>/mdview.log` when `MDVIEW_DEBUG` is set. A
/// release build has no console, so this is the only way to see shell
/// diagnostics from a packaged run.
pub(crate) fn debug_log(message: &str) {
    if !debug_enabled() {
        return;
    }
    let directory = files::data_dir_override().unwrap_or_else(std::env::temp_dir);
    let path = directory.join("mdview.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        use std::io::Write;
        let _ = writeln!(file, "{message}");
    }
}

/// Bring the existing window to the front. Explorer launches the forwarding
/// process with foreground permission, so doing the activation here is more
/// reliable than asking the already-running instance to steal focus.
unsafe fn activate_window(hwnd: HWND) {
    if IsIconic(hwnd).as_bool() {
        let _ = ShowWindow(hwnd, SW_RESTORE);
    } else {
        let _ = ShowWindow(hwnd, SW_SHOW);
    }

    let foreground = GetForegroundWindow();
    let current_thread = GetCurrentThreadId();
    let foreground_thread = if foreground.0.is_null() {
        0
    } else {
        GetWindowThreadProcessId(foreground, None)
    };
    if foreground_thread != 0 && foreground_thread != current_thread {
        let _ = AttachThreadInput(foreground_thread, current_thread, true);
        let _ = SetForegroundWindow(hwnd);
        let _ = AttachThreadInput(foreground_thread, current_thread, false);
    } else {
        let _ = SetForegroundWindow(hwnd);
    }
    let _ = BringWindowToTop(hwnd);
}

/// Find a window from a previous launch and hand it the documents. Returns true
/// when the caller should exit: the running instance owns the request. A launch
/// with no files simply brings the existing window to the front.
pub fn forward_to_existing(paths: &[String]) -> bool {
    unsafe {
        // The handle is intentionally never closed: the named mutex must live
        // as long as this process for the single-instance check to work.
        SetLastError(ERROR_SUCCESS);
        let _mutex = CreateMutexW(None, true, w!("Local\\ESP.Mdview.SingleInstance"));
        let last = GetLastError();
        if last != ERROR_ALREADY_EXISTS {
            debug_log(&format!("no other instance (last error {last:?})"));
            return false;
        }
        let Ok(hwnd) = FindWindowW(WINDOW_CLASS, None) else {
            debug_log("another instance holds the mutex but has no window yet");
            return false;
        };
        debug_log(&format!(
            "forwarding to an existing instance (hwnd={hwnd:?}, files={})",
            paths.len()
        ));
        if paths.is_empty() {
            activate_window(hwnd);
            return true;
        }
        let payload: Vec<u16> = paths
            .iter()
            .flat_map(|path| path.encode_utf16().chain(std::iter::once(0)))
            .collect();
        if payload.is_empty() {
            return false;
        }
        let data = COPYDATASTRUCT {
            dwData: 1,
            cbData: (payload.len() * size_of::<u16>()) as u32,
            lpData: payload.as_ptr() as *mut c_void,
        };
        activate_window(hwnd);
        let _ = SendMessageW(
            hwnd,
            WM_COPYDATA,
            Some(WPARAM(0)),
            Some(LPARAM(&data as *const _ as isize)),
        );
        true
    }
}

pub fn create_window(win: u64) {
    if with_shell(win, |_| ()).is_some() {
        return;
    }
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);

    unsafe {
        let instance: HMODULE = match GetModuleHandleW(None) {
            Ok(module) => module,
            Err(error) => {
                show_startup_error(&format!("The application module is unavailable: {error}"));
                return;
            }
        };
        let hinstance = HINSTANCE(instance.0);
        let dark = system_is_dark();
        let brush = CreateSolidBrush(if dark {
            COLORREF(0x0016110e)
        } else {
            COLORREF(0x00ffffff)
        });
        let window_class = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(window_proc),
            hInstance: hinstance,
            hIcon: std::mem::zeroed(),
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hbrBackground: brush,
            lpszClassName: WINDOW_CLASS,
            ..Default::default()
        };
        if !CLASS_REGISTERED.swap(true, std::sync::atomic::Ordering::Relaxed)
            && RegisterClassW(&window_class) == 0
        {
            CLASS_REGISTERED.store(false, std::sync::atomic::Ordering::Relaxed);
            show_startup_error("The application window class could not be registered.");
            return;
        }

        let style = WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_CLIPCHILDREN;
        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            WINDOW_CLASS,
            WINDOW_TITLE,
            style,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            1180,
            800,
            None,
            None,
            Some(hinstance),
            None,
        ) {
            Ok(hwnd) => hwnd,
            Err(error) => {
                show_startup_error(&format!("The window could not be created: {error}"));
                return;
            }
        };

        let shell = Shell {
            hwnd,
            environment: None,
            pending: BTreeMap::new(),
            tabs: BTreeMap::new(),
            active: 0,
            sidebar_view: None,
            sidebar_width: 0.0,
            sidebar_target: 0.0,
            sidebar_preferred: SIDEBAR_WIDTH,
            sidebar_anim_from: 0.0,
            sidebar_anim_start: None,
            sidebar_resizing: false,
            dialogs: VecDeque::new(),
            js_results: VecDeque::new(),
            timers: HashMap::new(),
            next_timer: 1,
            dark,
            maximized: false,
            fullscreen: None,
            icon: None,
            brush: Some(brush),
            debug,
            dpi: GetDpiForWindow(hwnd).max(96),
            geometry_generation: 0,
            in_size_move: false,
        };
        SHELLS.with(|slot| {
            if let Ok(mut shells) = slot.try_borrow_mut() {
                shells.insert(win, shell);
            }
        });
        if debug_enabled() {
            eprintln!(
                "mdview: window created on {:?}",
                std::thread::current().id()
            );
        }

        with_shell(win, |shell| {
            shell.apply_frame_theme(dark);
        });
        center(hwnd);
        if debug_enabled() {
            let mut rect = RECT::default();
            let _ = GetWindowRect(hwnd, &mut rect);
            eprintln!(
                "mdview: window rect after center: {}x{} at {},{}",
                rect.right - rect.left,
                rect.bottom - rect.top,
                rect.left,
                rect.top
            );
        }
        let existing_environment =
            WEBVIEW_ENVIRONMENT.with(|slot| slot.borrow().clone());
        if let Some(environment) = existing_environment.clone() {
            with_shell(win, |shell| {
                shell.environment = Some(environment);
            });
        }
        let _ = ShowWindow(hwnd, SW_SHOW);
        DragAcceptFiles(hwnd, true);
        if existing_environment.is_none() {
            start_environment(win, hwnd);
        }
        if debug_enabled() {
            eprintln!(
                "mdview: window created on {:?}",
                std::thread::current().id()
            );
        }
    }
}

/// Create the WebView2 environment. Deliberately a free function: the
/// environment callback can run before this call returns, and it must not find
/// the shell `RefCell` borrowed.
fn start_environment(_win: u64, hwnd: HWND) {
    if WEBVIEW_ENVIRONMENT.with(|slot| slot.borrow().is_some()) {
        return;
    }
    if WEBVIEW_ENVIRONMENT_PENDING.with(|flag| flag.replace(true)) {
        return;
    }
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe {
        options.set_additional_browser_arguments(
            "--allow-file-access-from-files --disable-features=msWebOOUI,msPdfOOUI".to_string(),
        );
    }
    let options: ICoreWebView2EnvironmentOptions = options.into();
    let Some(base_dir) = files::app_data_dir() else {
        startup_log("no writable data folder");
        show_startup_error(
            "ESP could not find a folder it can write to for its data.\n\n\
             Set the MDVIEW_DATA_DIR environment variable to a writable folder and start ESP again.",
        );
        return;
    };
    let data_folder = base_dir.join("WebView2");
    let created = std::fs::create_dir_all(&data_folder);
    if debug_enabled() {
        startup_log(&format!(
            "data={} profile={} create={created:?}",
            base_dir.display(),
            data_folder.display()
        ));
    }
    if let Err(error) = &created {
        startup_log(&format!("profile create error: {error}"));
        show_startup_error(&format!(
            "ESP could not create its data folder:\n{}\n\n{error}\n\n\
             Set the MDVIEW_DATA_DIR environment variable to a writable folder and start ESP again.",
            data_folder.display()
        ));
        return;
    }
    let folder = HSTRING::from(data_folder.to_string_lossy().as_ref());
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
        move |result, environment| {
            match (result, environment) {
                (Ok(()), Some(environment)) => {
                    if debug_enabled() {
                        eprintln!("mdview: WebView2 environment ready");
                        startup_log("environment ready");
                    }
                    WEBVIEW_ENVIRONMENT.with(|slot| {
                        *slot.borrow_mut() = Some(environment.clone());
                    });
                    set_environment(environment);
                }
                (result, _) => {
                    WEBVIEW_ENVIRONMENT_PENDING.with(|flag| flag.set(false));
                    eprintln!("mdview: WebView2 environment failed: {result:?}");
                    startup_log(&format!("environment failed: {result:?}"));
                    show_startup_error(&format!(
                        "Microsoft Edge WebView2 could not start.\n\n{result:?}\n\n\
                         Install or repair the WebView2 Runtime from \
                         https://go.microsoft.com/fwlink/p/?LinkId=2124703 and try again."
                    ));
                }
            }
            Ok(())
        },
    ));

    unsafe {
        let result = CreateCoreWebView2EnvironmentWithOptions(None, &folder, &options, &handler);
        if result.is_err() {
            eprintln!("mdview: CreateCoreWebView2EnvironmentWithOptions failed: {result:?}");
            show_startup_error(
                "Microsoft Edge WebView2 could not start. Install the WebView2 Runtime and try again.",
            );
        }
    }
    let _ = hwnd;
}

fn set_environment(environment: ICoreWebView2Environment) {
    let pending = SHELLS.with(|slot| {
        let Ok(mut shells) = slot.try_borrow_mut() else {
            return Vec::new();
        };
        let mut pending = Vec::new();
        for (win, shell) in shells.iter_mut() {
            if shell.environment.is_none() {
                shell.environment = Some(environment.clone());
                let tabs = std::mem::take(&mut shell.pending);
                if !tabs.is_empty() {
                    pending.push((*win, tabs));
                }
            }
        }
        pending
    });
    for (win, tabs) in pending {
        if debug_enabled() {
            eprintln!("mdview: {0} tab(s) waiting for a web view", tabs.len());
        }
        for (id, config) in tabs {
            start_tab(win, id, config);
        }
    }
}

/// Create the WebView2 controller for one tab. The controller callback may run
/// before this function returns, so the shell state is only borrowed in short
/// reads here and in `install_tab`.
fn start_tab(win: u64, id: u64, config: TabConfig) {
    let handles = with_shell(win, |shell| {
        shell
            .environment
            .clone()
            .map(|environment| (shell.hwnd, environment, shell.debug))
    })
    .flatten();
    let Some((hwnd, environment, debug)) = handles else {
        with_shell(win, |shell| shell.pending.insert(id, config));
        return;
    };
    let geometry = WindowGeometrySnapshot::capture(win, hwnd);
    let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
        move |result, controller| {
            match (result, controller) {
                (Ok(()), Some(controller)) => {
                    if debug {
                        eprintln!("mdview: web view for tab {id} created");
                    }
                    install_tab(win, hwnd, id, controller, config, debug, geometry)
                }
                (result, _) => {
                    eprintln!("mdview: web view for tab {id} failed: {result:?}");
                    startup_log(&format!("controller for tab {id} failed: {result:?}"));
                    let profile = files::app_data_dir()
                        .map(|dir| dir.join("WebView2").display().to_string())
                        .unwrap_or_else(|| "(no writable data folder)".to_string());
                    crate::windows::on_tab_failed(
                        win,
                        id,
                        &format!(
                            "The Microsoft Edge WebView2 browser could not start.\n\n\
                             Data folder: {profile}\n\
                             Error: {result:?}\n\n\
                             Set MDVIEW_DATA_DIR to a writable folder, or reinstall the WebView2 \
                             Runtime, then try again."
                        ),
                    );
                }
            }
            Ok(())
        },
    ));
    unsafe {
        let result = environment.CreateCoreWebView2Controller(hwnd, &handler);
        if debug {
            eprintln!("mdview: CreateCoreWebView2Controller(tab {id}) -> {result:?}");
        }
        if let Err(error) = result {
            crate::windows::on_tab_failed(win, id, &format!("Web view error: {error}"));
        }
    }
}

/// Append a startup diagnostic line next to the executable, falling back to the
/// temp folder when the program folder is read-only. Always on (and silent on
/// failure): startup failures are hard to diagnose from a GUI-subsystem process
/// without a console.
pub(crate) fn startup_log(message: &str) {
    let mut targets: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            targets.push(dir.join("mdview-startup.log"));
        }
    }
    targets.push(std::env::temp_dir().join("ESP-startup.log"));

    for path in targets {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write;
            let _ = writeln!(file, "[{}] {message}", std::process::id());
            return;
        }
    }
}

pub(crate) fn debug_enabled() -> bool {
    std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false)
}

fn window_size_path() -> Option<PathBuf> {
    files::app_data_dir().map(|dir| dir.join("window.json"))
}

/// Saved dimensions are logical pixels (96 DPI), so a window moved between
/// monitors with different scaling keeps a sensible physical size.
fn load_saved_window_size() -> Option<(i32, i32)> {
    let text = std::fs::read_to_string(window_size_path()?).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    let width = value.get("width").and_then(serde_json::Value::as_i64)?;
    let height = value.get("height").and_then(serde_json::Value::as_i64)?;
    if width <= 0 || height <= 0 {
        return None;
    }
    Some((width.min(10000) as i32, height.min(10000) as i32))
}

fn save_window_size(hwnd: HWND, width: i32, height: i32) {
    if width <= 0 || height <= 0 {
        return;
    }
    let Some(path) = window_size_path() else {
        return;
    };
    let scale = unsafe { GetDpiForWindow(hwnd) }.max(96) as f64 / 96.0;
    let payload = serde_json::json!({
        "width": (width as f64 / scale).round() as i32,
        "height": (height as f64 / scale).round() as i32,
    });
    let Ok(text) = serde_json::to_string_pretty(&payload) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = files::write_text(&path, &format!("{text}\n"));
}

unsafe fn save_current_window_size(hwnd: HWND) {
    let mut placement = WINDOWPLACEMENT {
        length: size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    if GetWindowPlacement(hwnd, &mut placement).is_ok() {
        let normal = placement.rcNormalPosition;
        save_window_size(hwnd, normal.right - normal.left, normal.bottom - normal.top);
    }
}

fn center(hwnd: HWND) {
    unsafe {
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut info).as_bool() {
            return;
        }
        let work = info.rcWork;
        let dpi = GetDpiForWindow(hwnd);
        let scale = dpi.max(96) as f64 / 96.0;
        let margin = (20.0 * scale) as i32;
        let min_width = (620.0 * scale) as i32;
        let min_height = (460.0 * scale) as i32;
        let max_width = (work.right - work.left - margin * 2).max(min_width);
        let max_height = (work.bottom - work.top - margin * 2).max(min_height);
        let saved = load_saved_window_size();
        let (logical_width, logical_height) = saved.unwrap_or((1180, 800));
        debug_log(&format!("center: dpi={dpi} work={work:?} saved={saved:?}"));
        let width = ((logical_width as f64 * scale).round() as i32).clamp(min_width, max_width);
        let height = ((logical_height as f64 * scale).round() as i32).clamp(min_height, max_height);
        let x = work.left + (work.right - work.left - width) / 2;
        let y = work.top + (work.bottom - work.top - height) / 2;
        let _ = SetWindowPos(
            hwnd,
            None,
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

fn install_tab(
    win: u64,
    hwnd: HWND,
    id: u64,
    controller: ICoreWebView2Controller,
    config: TabConfig,
    debug: bool,
    geometry: Option<WindowGeometrySnapshot>,
) {
    unsafe {
        let mut client = RECT::default();
        let _ = GetClientRect(hwnd, &mut client);
        let _ = controller.SetBounds(client);
        let visible = with_shell(win, |shell| {
            if shell.sidebar_view == Some(id) {
                shell.sidebar_width > 0.5
            } else {
                id == shell.active
            }
        })
        .unwrap_or(false);
        let _ = controller.SetIsVisible(visible);
        if let Ok(controller2) = controller.cast::<ICoreWebView2Controller2>() {
            let _ = controller2.SetDefaultBackgroundColor(config.background);
        }
        let _ = controller.SetZoomFactor(config.zoom);
        if let Ok(controller4) = controller.cast::<ICoreWebView2Controller4>() {
            // Let the host window receive dropped files instead of the page.
            let _ = controller4.SetAllowExternalDrop(false);
        }

        let Ok(webview) = controller.CoreWebView2() else {
            crate::windows::on_tab_failed(win, id, "The web view did not finish initialising.");
            return;
        };
        if let Ok(settings) = webview.Settings() {
            let _ = settings.SetAreDefaultContextMenusEnabled(true);
            let _ = settings.SetAreDevToolsEnabled(debug);
            let _ = settings.SetIsStatusBarEnabled(false);
            let _ = settings.SetIsZoomControlEnabled(false);
        }
        if let Ok(settings) = webview
            .Settings()
            .and_then(|settings| settings.cast::<ICoreWebView2Settings3>())
        {
            let _ = settings.SetAreBrowserAcceleratorKeysEnabled(false);
        }

        let home = config.uri.clone();
        let mut token = 0;
        let message_home = home.clone();
        let _ = webview.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut raw = PWSTR::null();
                if args.WebMessageAsJson(&mut raw).is_ok() {
                    let message = take_pwstr(raw);
                    handle_bridge_message(win, id, &message_home, &message);
                }
                Ok(())
            })),
            &mut token,
        );

        let mut token = 0;
        let navigation_home = home.clone();
        let _ = webview.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut raw = PWSTR::null();
                args.Uri(&mut raw)?;
                let target = take_pwstr(raw);
                if is_shell_uri(&target, &navigation_home) {
                    return Ok(());
                }
                args.SetCancel(true)?;
                on_open_uri(win, &target);
                Ok(())
            })),
            &mut token,
        );

        let mut token = 0;
        let _ = webview.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut raw = PWSTR::null();
                args.Uri(&mut raw)?;
                args.SetHandled(true)?;
                on_open_uri(win, &take_pwstr(raw));
                Ok(())
            })),
            &mut token,
        );

        // Voice notes need the microphone on the app's own local page. Remote
        // preview content and other permissions stay untouched/denied.
        let mut token = 0;
        let _ = webview.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                    let mut raw = PWSTR::null();
                    args.Uri(&mut raw)?;
                    let uri = take_pwstr(raw);
                    let local = uri.starts_with("file://")
                        || uri.contains("://127.0.0.1")
                        || uri.contains("://localhost");
                    args.SetState(if local {
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW
                    } else {
                        COREWEBVIEW2_PERMISSION_STATE_DENY
                    })?;
                }
                Ok(())
            })),
            &mut token,
        );

        let mut token = 0;
        let _ = webview.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_sender, args| {
                let success = args
                    .map(|args| {
                        let mut ok = BOOL(0);
                        args.IsSuccess(&mut ok).is_ok() && ok.as_bool()
                    })
                    .unwrap_or(false);
                if debug {
                    eprintln!("mdview: navigation completed for tab {id}: success={success}");
                }
                if success {
                    crate::windows::on_tab_ready(win, id);
                } else {
                    crate::windows::on_tab_failed(win, id, "The interface could not be loaded.");
                }
                Ok(())
            })),
            &mut token,
        );

        // Register the tab before navigating so a fast navigation-complete
        // callback always finds it.
        let navigate_with = webview.clone();
        with_shell(win, |shell| {
            shell.tabs.insert(
                id,
                TabView {
                    controller,
                    webview,
                },
            );
            shell.resize_webviews();
        });

        if !config.uri.is_empty() {
            let uri = HSTRING::from(config.uri.as_str());
            if debug {
                eprintln!("mdview: navigating tab {id} to {}", config.uri);
            }
            if let Err(error) = navigate_with.Navigate(PCWSTR(uri.as_ptr())) {
                crate::windows::on_tab_failed(win, id, &format!("Navigation failed: {error}"));
            }
        }
        if let Some(geometry) = geometry {
            geometry.restore(win, hwnd);
        }
    }
}

fn is_shell_uri(target: &str, home: &str) -> bool {
    target == home
        || target.is_empty()
        || target == "about:blank"
        || target == "about:srcdoc"
        || target.starts_with("data:")
        || target.starts_with("blob:")
}

/// Messages that belong to the native shell are handled here; everything else
/// goes to the shared document model.
fn handle_bridge_message(win: u64, tab: u64, _home: &str, message: &str) {
    if debug_enabled() {
        let brief: String = message.chars().take(200).collect();
        debug_log(&format!("bridge[win {win} tab {tab}]: {brief}"));
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(message) {
        match value.get("type").and_then(|kind| kind.as_str()) {
            Some("window") => {
                if let Some(action) = value.get("action").and_then(|action| action.as_str()) {
                    shell_window_action(win, action);
                }
                return;
            }
            Some("command") => {
                if let Some(command) = value.get("command").and_then(|command| command.as_i64()) {
                    let target = value.get("tab").and_then(|tab| tab.as_u64()).unwrap_or(0);
                    crate::windows::on_command(win, target, command as i32);
                }
                return;
            }
            _ => {}
        }
    }
    crate::windows::on_bridge(win, tab, message);
}

/* ------------------------------------------------------------------------- *
 * Window and tab operations
 * ------------------------------------------------------------------------- */

pub fn present(win: u64) {
    let hwnd = with_shell(win, |shell| shell.hwnd);
    if let Some(hwnd) = hwnd {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = SetForegroundWindow(hwnd);
        }
        with_shell(win, |shell| shell.focus_active());
    }
}

pub fn run() {
    if debug_enabled() {
        eprintln!("mdview: message loop starting");
    }
    let mut message = MSG::default();
    unsafe {
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            let _ = DispatchMessageW(&message);
        }
    }
    if debug_enabled() {
        eprintln!("mdview: message loop finished");
    }
}

/// Leave the message loop; `main` turns the requested exit code into the
/// process exit status once no COM callback is on the stack.
pub fn quit() {
    unsafe {
        PostQuitMessage(0);
    }
}

/// Drop the shell and its COM objects while COM is still initialised. Leaving
/// WebView2 alive until process exit makes its DLL detach callbacks touch an
/// already-destroyed thread-local, which panics across a `nounwind` boundary.
pub fn teardown() {
    let shells = SHELLS.with(|slot| {
        std::mem::take(&mut *slot.borrow_mut())
    });
    drop(shells);
    unsafe {
        let _ = CoUninitialize();
    }
}

pub fn close_window(win: u64) {
    let hwnd = with_shell(win, |shell| shell.hwnd);
    if let Some(hwnd) = hwnd {
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        watch::unwatch_window(win);
        let was_last = SHELLS.with(|slot| {
            if let Ok(mut shells) = slot.try_borrow_mut() {
                shells.remove(&win);
                shells.is_empty()
            } else {
                false
            }
        });
        crate::windows::on_native_window_closed(win);
        if was_last {
            unsafe {
                PostQuitMessage(0);
            }
        }
    }
}

pub fn app_terminate() {
    let windows = SHELLS.with(|slot| {
        slot.try_borrow()
            .ok()
            .map(|shells| {
                shells
                    .iter()
                    .map(|(win, shell)| (*win, shell.hwnd))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    });
    for (win, hwnd) in &windows {
        watch::unwatch_window(*win);
        unsafe {
            let _ = DestroyWindow(*hwnd);
        }
    }
    if !windows.is_empty() {
        SHELLS.with(|slot| {
            if let Ok(mut shells) = slot.try_borrow_mut() {
                shells.clear();
            }
        });
    }
    unsafe {
        PostQuitMessage(0);
    }
}

pub fn set_title(win: u64, title: &str) {
    if let Some(hwnd) = with_shell(win, |shell| shell.hwnd) {
        unsafe {
            let title = HSTRING::from(title);
            let _ = SetWindowTextW(hwnd, &title);
        }
    }
}

pub fn is_maximized(win: u64) -> bool {
    with_shell(win, |shell| unsafe { IsZoomed(shell.hwnd).as_bool() }).unwrap_or(false)
}

pub fn window_frame(win: u64) -> Option<[f64; 4]> {
    with_shell(win, |shell| unsafe {
        let mut placement = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        if GetWindowPlacement(shell.hwnd, &mut placement).is_err() {
            return [0.0, 0.0, 0.0, 0.0];
        }
        let rect = placement.rcNormalPosition;
        [
            rect.left as f64,
            rect.top as f64,
            (rect.right - rect.left) as f64,
            (rect.bottom - rect.top) as f64,
        ]
    })
    .filter(|frame| frame[2] > 0.0 && frame[3] > 0.0)
}

pub fn window_set_frame(win: u64, frame: [f64; 4]) {
    if !(frame[2] > 0.0 && frame[3] > 0.0) {
        return;
    }
    with_shell(win, |shell| unsafe {
        let _ = SetWindowPos(
            shell.hwnd,
            None,
            frame[0].round() as i32,
            frame[1].round() as i32,
            frame[2].round() as i32,
            frame[3].round() as i32,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    });
}

pub fn toggle_fullscreen(win: u64) {
    enum Action {
        Enter,
        Exit(WINDOWPLACEMENT, WINDOW_STYLE),
        None,
    }

    let action = with_shell(win, |shell| unsafe {
        match shell.fullscreen.take() {
            None => {
                let mut placement = WINDOWPLACEMENT {
                    length: size_of::<WINDOWPLACEMENT>() as u32,
                    ..Default::default()
                };
                if GetWindowPlacement(shell.hwnd, &mut placement).is_err() {
                    return Action::None;
                }
                let style = WINDOW_STYLE(GetWindowLongPtrW(shell.hwnd, GWL_STYLE) as u32);
                shell.fullscreen = Some((placement, style));
                Action::Enter
            }
            Some((placement, style)) => {
                shell.fullscreen = None;
                Action::Exit(placement, style)
            }
        }
    });
    let Some(action) = action else {
        return;
    };
    let Some(hwnd) = with_shell(win, |shell| shell.hwnd) else {
        return;
    };
    unsafe {
        match action {
            Action::Enter => {
                let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                let mut info = MONITORINFO {
                    cbSize: size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if !GetMonitorInfoW(monitor, &mut info).as_bool() {
                    return;
                }
                let screen = info.rcMonitor;
                let _ = SetWindowLongPtrW(hwnd, GWL_STYLE, WS_POPUP.0 as isize);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    screen.left,
                    screen.top,
                    screen.right - screen.left,
                    screen.bottom - screen.top,
                    SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                );
            }
            Action::Exit(placement, style) => {
                let _ = SetWindowLongPtrW(hwnd, GWL_STYLE, style.0 as isize);
                let _ = SetWindowPlacement(hwnd, &placement);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_NOTOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                );
            }
            Action::None => {}
        }
    }
    with_shell(win, |shell| shell.resize_webviews());
}

pub fn set_app_icon(path: &str) {
    let source = Path::new(path);
    let icon_path = if source
        .extension()
        .map(|ext| ext.eq_ignore_ascii_case("ico"))
        == Some(true)
    {
        source.to_path_buf()
    } else {
        source.with_file_name("icon.ico")
    };
    if !icon_path.is_file() {
        return;
    }
    let wide = HSTRING::from(icon_path.to_string_lossy().as_ref());
    unsafe {
        let Ok(handle) = LoadImageW(
            None,
            &wide,
            IMAGE_ICON,
            0,
            0,
            LR_LOADFROMFILE | LR_DEFAULTSIZE,
        ) else {
            return;
        };
        let icon = HICON(handle.0);
        SHELLS.with(|slot| {
            if let Ok(mut shells) = slot.try_borrow_mut() {
                for shell in shells.values_mut() {
                    shell.icon = Some(icon);
                    let _ = SendMessageW(
                        shell.hwnd,
                        WM_SETICON,
                        Some(WPARAM(ICON_BIG as usize)),
                        Some(LPARAM(icon.0 as isize)),
                    );
                    let _ = SendMessageW(
                        shell.hwnd,
                        WM_SETICON,
                        Some(WPARAM(ICON_SMALL as usize)),
                        Some(LPARAM(icon.0 as isize)),
                    );
                }
            }
        });
    }
}

pub fn apply_theme(win: u64, dark: bool) {
    with_shell(win, |shell| {
        // Always re-apply: the window is created with a provisional brush, and
        // the first call with the system theme must still set the DWM frame.
        shell.dark = dark;
        shell.apply_frame_theme(dark);
    });
}

/// The header is drawn by the page, which knows the active document kind and
/// makes a CSV header solid; nothing native is needed beyond that state.
pub fn set_header_transparent(_win: u64, _transparent: bool) {}

pub fn tab_create(win: u64, tab: u64, index_uri: &str) {
    let config = TabConfig {
        uri: index_uri.to_string(),
        zoom: 1.0,
        background: with_shell(win, |shell| background_color(shell.dark))
            .unwrap_or_else(|| background_color(false)),
    };
    let has_environment = with_shell(win, |shell| shell.environment.is_some()).unwrap_or(false);
    if has_environment {
        start_tab(win, tab, config);
    } else {
        with_shell(win, |shell| {
            shell.pending.insert(tab, config);
        });
    }
}

pub fn tab_load(win: u64, tab: u64, uri: &str) {
    let webview = with_shell(win, |shell| {
        if let Some(config) = shell.pending.get_mut(&tab) {
            config.uri = uri.to_string();
            return None;
        }
        shell.tabs.get(&tab).map(|view| view.webview.clone())
    })
    .flatten();
    if let Some(webview) = webview {
        let target = HSTRING::from(uri);
        unsafe {
            let _ = webview.Navigate(PCWSTR(target.as_ptr()));
        }
    }
}

#[allow(dead_code)]
pub fn tab_remove(win: u64, tab: u64) {
    with_shell(win, |shell| {
        shell.pending.remove(&tab);
        if let Some(view) = shell.tabs.remove(&tab) {
            unsafe {
                let _ = view.controller.Close();
            }
        }
    });
}

pub fn tab_select(win: u64, tab: u64) {
    with_shell(win, |shell| {
        shell.active = tab;
        shell.resize_webviews();
    });
}

/// The persistent workspace sidebar lives in its own WebView2 controller so
/// document loads never repaint it. Attach the view before creating it.
pub fn sidebar_attach(win: u64, tab: u64) {
    with_shell(win, |shell| {
        shell.sidebar_view = Some(tab);
        shell.sidebar_width = shell.sidebar_preferred;
        shell.sidebar_target = shell.sidebar_preferred;
        shell.sidebar_anim_start = None;
        shell.resize_webviews();
    });
}

pub fn sidebar_set_open(win: u64, open: bool, animate: bool) {
    with_shell(win, |shell| {
        let target = if open { shell.sidebar_preferred } else { 0.0 };
        shell.sidebar_target = target;
        if !animate {
            shell.sidebar_width = target;
            shell.sidebar_anim_start = None;
            unsafe {
                let _ = KillTimer(Some(shell.hwnd), SIDEBAR_TIMER_ID);
            }
            shell.resize_webviews();
        } else {
            shell.sidebar_anim_from = shell.sidebar_width;
            shell.sidebar_anim_start = Some(Instant::now());
            unsafe {
                let _ = SetTimer(Some(shell.hwnd), SIDEBAR_TIMER_ID, 16, None);
            }
            shell.resize_webviews();
        }
    });
}

pub fn sidebar_resize_start(win: u64) {
    with_shell(win, |shell| {
        if shell.sidebar_view.is_none() {
            return;
        }
        shell.sidebar_resizing = true;
        shell.sidebar_anim_start = None;
        shell.sidebar_anim_from = shell.sidebar_width;
        shell.sidebar_target = shell.sidebar_width;
        unsafe {
            let _ = KillTimer(Some(shell.hwnd), SIDEBAR_TIMER_ID);
            SetCapture(shell.hwnd);
        }
    });
}

pub fn tab_set_zoom(win: u64, tab: u64, zoom: f64) {
    let controller = with_shell(win, |shell| {
        if let Some(config) = shell.pending.get_mut(&tab) {
            config.zoom = zoom;
            return None;
        }
        shell.tabs.get(&tab).map(|view| view.controller.clone())
    })
    .flatten();
    if let Some(controller) = controller {
        unsafe {
            let _ = controller.SetZoomFactor(zoom);
        }
    }
}

pub fn tab_set_background(win: u64, tab: u64, color: &str) {
    let color = parse_color(color);
    let controller = with_shell(win, |shell| {
        if let Some(config) = shell.pending.get_mut(&tab) {
            config.background = color;
            return None;
        }
        shell.tabs.get(&tab).map(|view| view.controller.clone())
    })
    .flatten();
    if let Some(controller) = controller {
        if let Ok(controller2) = controller.cast::<ICoreWebView2Controller2>() {
            unsafe {
                let _ = controller2.SetDefaultBackgroundColor(color);
            }
        }
    }
}

pub fn tab_focus(win: u64, tab: u64) {
    let controller =
        with_shell(win, |shell| shell.tabs.get(&tab).map(|view| view.controller.clone()))
            .flatten();
    if let Some(controller) = controller {
        unsafe {
            let _ = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        }
    }
}

pub fn tab_eval(win: u64, tab: u64, script: &str, request: u64) {
    if debug_enabled() {
        let brief: String = script.chars().take(80).collect();
        debug_log(&format!("eval[{request}] tab {tab}: {brief}"));
    }
    let webview =
        with_shell(win, |shell| shell.tabs.get(&tab).map(|view| view.webview.clone())).flatten();
    let Some(webview) = webview else {
        deliver_js_result(win, request, None);
        return;
    };
    let handler = ExecuteScriptCompletedHandler::create(Box::new(move |result, json| {
        if result.is_err() {
            debug_log(&format!("eval[{request}] failed: {result:?}"));
            deliver_js_result(win, request, None);
        } else {
            debug_log(&format!(
                "eval[{request}] ok: {} chars",
                json.chars().count()
            ));
            deliver_js_result(win, request, script_result(&json));
        }
        Ok(())
    }));
    let script = HSTRING::from(script);
    unsafe {
        if let Err(error) = webview.ExecuteScript(PCWSTR(script.as_ptr()), &handler) {
            debug_log(&format!("eval[{request}] ExecuteScript error: {error}"));
            deliver_js_result(win, request, None);
        }
    }
}

/// Hand a script result to the document model through the message loop. The
/// completion can run synchronously inside `ExecuteScript`, which is called
/// from a model method; delivering it directly would hit the model's borrow.
fn deliver_js_result(win: u64, request: u64, value: Option<String>) {
    let posted = with_shell(win, |shell| {
        shell.js_results.push_back((request, value));
        unsafe {
            PostMessageW(
                Some(shell.hwnd),
                WM_APP + MSG_JS_RESULT,
                WPARAM(0),
                LPARAM(0),
            )
            .is_ok()
        }
    });
    debug_log(&format!(
        "js result queued: req {request} posted={posted:?}"
    ));
    if posted != Some(true) {
        on_js_result(request, None);
    }
}

fn drain_js_results(win: u64) {
    loop {
        let next = with_shell(win, |shell| shell.js_results.pop_front()).flatten();
        let Some((request, value)) = next else {
            break;
        };
        debug_log(&format!("js result delivered: req {request}"));
        on_js_result(request, value);
    }
}

/// Execute a script whose result nobody reads (window state pushes).
fn eval_in_tab(view: &TabView, script: &str) {
    let handler = ExecuteScriptCompletedHandler::create(Box::new(|_result, _json| Ok(())));
    let script = HSTRING::from(script);
    unsafe {
        let _ = view
            .webview
            .ExecuteScript(PCWSTR(script.as_ptr()), &handler);
    }
}

pub fn later(win: u64, request: u64, ms: u32) {
    with_shell(win, |shell| {
        let id = shell.next_timer;
        shell.next_timer += 1;
        shell.timers.insert(id, request);
        unsafe {
            if SetTimer(Some(shell.hwnd), id, ms.max(1), None) == 0 {
                shell.timers.remove(&id);
            }
        }
    });
}

pub fn minimize(win: u64) {
    if let Some(hwnd) = with_shell(win, |shell| shell.hwnd) {
        unsafe {
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
        }
    }
}

pub fn toggle_maximize(win: u64) {
    let target =
        with_shell(win, |shell| unsafe { (shell.hwnd, IsZoomed(shell.hwnd).as_bool()) });
    let Some((hwnd, maximized)) = target else {
        return;
    };
    unsafe {
        let _ = ShowWindow(hwnd, if maximized { SW_RESTORE } else { SW_MAXIMIZE });
    }
}

pub fn start_drag(win: u64) {
    if let Some(hwnd) = with_shell(win, |shell| shell.hwnd) {
        unsafe {
            let _ = ReleaseCapture();
            let _ = SendMessageW(
                hwnd,
                WM_NCLBUTTONDOWN,
                Some(WPARAM(HTCAPTION as usize)),
                Some(LPARAM(0)),
            );
        }
    }
}

/// Start a native sizing loop from a pointer drag over the page edges. The
/// WebView2 child covers the client area, so this complements the native
/// `WM_NCHITTEST` border for the narrow non-client strip.
fn start_resize(win: u64, hit: u32) {
    let Some(hwnd) = with_shell(win, |shell| shell.hwnd) else {
        return;
    };
    let blocked = with_shell(win, |shell| shell.fullscreen.is_some()).unwrap_or(true)
        || unsafe { IsZoomed(hwnd).as_bool() };
    if blocked {
        return;
    }
    unsafe {
        let _ = ReleaseCapture();
        let _ = SendMessageW(
            hwnd,
            WM_NCLBUTTONDOWN,
            Some(WPARAM(hit as usize)),
            Some(LPARAM(0)),
        );
    }
}

fn shell_window_action(win: u64, action: &str) {
    debug_log(&format!("window action: {action}"));
    match action {
        "drag" => start_drag(win),
        "resize-left" => start_resize(win, HTLEFT),
        "resize-right" => start_resize(win, HTRIGHT),
        "resize-bottom" => start_resize(win, HTBOTTOM),
        "resize-bottom-left" => start_resize(win, HTBOTTOMLEFT),
        "resize-bottom-right" => start_resize(win, HTBOTTOMRIGHT),
        "minimize" => minimize(win),
        "toggle-maximize" => toggle_maximize(win),
        "menu" => {
            if let Some(hwnd) = with_shell(win, |shell| shell.hwnd) {
                show_header_menu(win, hwnd);
            }
        }
        "close" => {
            if let Some(hwnd) = with_shell(win, |shell| shell.hwnd) {
                unsafe {
                    let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
        }
        _ => {}
    }
}

/// Native overflow menu for commands that have no dedicated header button
/// (reload, export, shortcut help, settings and About).
fn show_header_menu(win: u64, hwnd: HWND) {
    use crate::windows::backend::{
        CMD_ABOUT, CMD_EXPORT, CMD_NEW_WINDOW, CMD_OPEN_FOLDER, CMD_RELOAD, CMD_SETTINGS,
        CMD_SHORTCUTS,
    };
    unsafe {
        let Ok(menu) = CreatePopupMenu() else {
            return;
        };
        let new_window = wide(&format!(
            "{}\tCtrl+Shift+N",
            crate::i18n::tr("New Window")
        ));
        let open_folder = wide(&format!(
            "{}\tCtrl+Shift+O",
            crate::i18n::tr("Open Folder…")
        ));
        let reload = wide(&format!(
            "{}\tCtrl+R",
            crate::i18n::tr("Reload from disk")
        ));
        let export = wide(crate::i18n::tr("Export as HTML…"));
        let shortcuts = wide(&format!("{}\t?", crate::i18n::tr("Keyboard shortcuts")));
        let settings = wide(crate::i18n::tr("Settings…"));
        let about = wide(crate::i18n::tr("About ESP"));
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_NEW_WINDOW as usize,
            PCWSTR(new_window.as_ptr()),
        );
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_OPEN_FOLDER as usize,
            PCWSTR(open_folder.as_ptr()),
        );
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_RELOAD as usize,
            PCWSTR(reload.as_ptr()),
        );
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_EXPORT as usize,
            PCWSTR(export.as_ptr()),
        );
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_SHORTCUTS as usize,
            PCWSTR(shortcuts.as_ptr()),
        );
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_SETTINGS as usize,
            PCWSTR(settings.as_ptr()),
        );
        let _ = AppendMenuW(
            menu,
            MF_STRING,
            CMD_ABOUT as usize,
            PCWSTR(about.as_ptr()),
        );
        let mut point = POINT::default();
        let _ = GetCursorPos(&mut point);
        let selected = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            point.x,
            point.y,
            None,
            hwnd,
            None,
        );
        let _ = DestroyMenu(menu);
        if selected.0 != 0 {
            crate::windows::on_command(win, 0, selected.0);
        }
    }
}

pub fn system_is_dark() -> bool {
    let mut value = 1u32;
    let mut size = size_of::<u32>() as u32;
    unsafe {
        let status = RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("AppsUseLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some(&mut value as *mut u32 as *mut c_void),
            Some(&mut size),
        );
        status == ERROR_SUCCESS && value == 0
    }
}

pub fn open_external(uri: &str) {
    let target = if uri.starts_with("file://") {
        files::uri_to_path(uri)
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|| uri.to_string())
    } else {
        uri.to_string()
    };
    let target = HSTRING::from(target);
    unsafe {
        ShellExecuteW(None, w!("open"), &target, None, None, SW_SHOWNORMAL);
    }
}

pub fn show_startup_error(detail: &str) {
    let detail = HSTRING::from(detail);
    unsafe {
        MessageBoxW(None, &detail, w!("ESP"), MB_OK | MB_ICONERROR);
    }
}

/* ------------------------------------------------------------------------- *
 * Dialog queue
 * ------------------------------------------------------------------------- */

pub fn queue_dialog(win: u64, dialog: dialogs::Dialog) {
    with_shell(win, |shell| {
        shell.dialogs.push_back(dialog);
        unsafe {
            let _ = PostMessageW(
                Some(shell.hwnd),
                WM_APP + MSG_RUN_DIALOG,
                WPARAM(win as usize),
                LPARAM(0),
            );
        }
    });
}

fn run_next_dialog(win: u64, hwnd: HWND) {
    let dialog = with_shell(win, |shell| shell.dialogs.pop_front()).flatten();
    let Some(dialog) = dialog else {
        return;
    };
    dialogs::run(hwnd, dialog);
}

/* ------------------------------------------------------------------------- *
 * Shell helpers
 * ------------------------------------------------------------------------- */

impl Shell {
    fn apply_frame_theme(&mut self, dark: bool) {
        unsafe {
            let dark_flag = BOOL::from(dark);
            let _ = DwmSetWindowAttribute(
                self.hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark_flag as *const _ as *const c_void,
                size_of::<BOOL>() as u32,
            );
            let corner = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                self.hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner as *const _ as *const c_void,
                size_of::<i32>() as u32,
            );
            let background = if dark {
                COLORREF(0x0016110e)
            } else {
                COLORREF(0x00ffffff)
            };
            let border = COLORREF(if dark { 0x00262d37 } else { 0x00e3e7ec });
            let _ = DwmSetWindowAttribute(
                self.hwnd,
                DWMWA_BORDER_COLOR,
                &border as *const _ as *const c_void,
                size_of::<COLORREF>() as u32,
            );
            if let Some(old) = self.brush.take() {
                let _ = DeleteObject(HGDIOBJ(old.0));
            }
            let brush = CreateSolidBrush(background);
            self.brush = Some(brush);
            SetClassLongPtrW(self.hwnd, GCLP_HBRBACKGROUND, brush.0 as isize);
            let _ = InvalidateRect(Some(self.hwnd), None, true);
        }
    }

    fn resize_webviews(&self) {
        let mut client = RECT::default();
        unsafe {
            if GetClientRect(self.hwnd, &mut client).is_err() {
                return;
            }
            let scale = self.dpi.max(96) as f64 / 96.0;
            let sidebar_width = ((self.sidebar_width.max(0.0) * scale).round() as i32)
                .clamp(0, client.right - client.left);
            for (id, view) in &self.tabs {
                let mut bounds = client;
                if self.sidebar_view == Some(*id) {
                    bounds.left = client.left;
                    bounds.right = (client.left + sidebar_width).min(client.right);
                    let _ = view.controller.SetBounds(bounds);
                    let _ = view.controller.SetIsVisible(sidebar_width > 0);
                } else {
                    bounds.left = (client.left + sidebar_width).min(client.right);
                    let _ = view.controller.SetBounds(bounds);
                    let _ = view.controller.SetIsVisible(*id == self.active);
                }
            }
        }
    }

    fn tick_sidebar_animation(&mut self) {
        let Some(start) = self.sidebar_anim_start else {
            unsafe {
                let _ = KillTimer(Some(self.hwnd), SIDEBAR_TIMER_ID);
            }
            return;
        };
        let t = (start.elapsed().as_secs_f64() / 0.18).min(1.0);
        let eased = 1.0 - (1.0 - t).powi(3);
        self.sidebar_width =
            self.sidebar_anim_from + (self.sidebar_target - self.sidebar_anim_from) * eased;
        if t >= 1.0 {
            self.sidebar_width = self.sidebar_target;
            self.sidebar_anim_start = None;
            unsafe {
                let _ = KillTimer(Some(self.hwnd), SIDEBAR_TIMER_ID);
            }
        }
        self.resize_webviews();
    }

    fn resize_sidebar_from_cursor(&mut self) {
        if !self.sidebar_resizing {
            return;
        }
        let mut point = POINT::default();
        unsafe {
            if GetCursorPos(&mut point).is_err() {
                return;
            }
            let _ = ScreenToClient(self.hwnd, &mut point);
        }
        let scale = self.dpi.max(96) as f64 / 96.0;
        let width = (point.x as f64 / scale).clamp(120.0, 480.0);
        self.sidebar_width = width;
        self.sidebar_preferred = width;
        self.sidebar_target = width;
        self.sidebar_anim_from = width;
        self.resize_webviews();
    }

    fn finish_sidebar_resize(&mut self) {
        if !self.sidebar_resizing {
            return;
        }
        self.sidebar_resizing = false;
        unsafe {
            let _ = ReleaseCapture();
        }
        self.resize_webviews();
    }

    fn focus_active(&self) {
        if let Some(view) = self.tabs.get(&self.active) {
            unsafe {
                let _ = view
                    .controller
                    .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        }
    }

    fn push_window_state(&self) {
        let script = format!(
            "window.mdtool && window.mdtool.setMaximized({});",
            self.maximized
        );
        for view in self.tabs.values() {
            eval_in_tab(view, &script);
        }
    }
}

fn background_color(dark: bool) -> COREWEBVIEW2_COLOR {
    if dark {
        COREWEBVIEW2_COLOR {
            R: 0x0e,
            G: 0x11,
            B: 0x16,
            A: 255,
        }
    } else {
        COREWEBVIEW2_COLOR {
            R: 0xff,
            G: 0xff,
            B: 0xff,
            A: 255,
        }
    }
}

fn parse_color(value: &str) -> COREWEBVIEW2_COLOR {
    let hex = value.trim_start_matches('#');
    if hex.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&hex[0..2], 16),
            u8::from_str_radix(&hex[2..4], 16),
            u8::from_str_radix(&hex[4..6], 16),
        ) {
            return COREWEBVIEW2_COLOR {
                R: r,
                G: g,
                B: b,
                A: 255,
            };
        }
    }
    background_color(false)
}

/// WebView2 returns script results as JSON; the shared model expects the value
/// itself, matching what `WKWebView.evaluateJavaScript` hands the macOS shell.
fn script_result(raw: &str) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(serde_json::Value::String(text)) => Some(text),
        Ok(serde_json::Value::Null) => None,
        _ => Some(raw.to_string()),
    }
}

/* ------------------------------------------------------------------------- *
 * Window procedure
 * ------------------------------------------------------------------------- */

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let win = shell_win_for_hwnd(hwnd).unwrap_or(0);
    match message {
        WM_NCCALCSIZE => {
            if wparam.0 == 0 {
                return LRESULT(0);
            }
            let params = &mut *(lparam.0 as *mut NCCALCSIZE_PARAMS);
            if with_shell_hwnd(hwnd, |shell| shell.fullscreen.is_some()).unwrap_or(false) {
                let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                let mut info = MONITORINFO {
                    cbSize: size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if GetMonitorInfoW(monitor, &mut info).as_bool() {
                    params.rgrc[0] = info.rcMonitor;
                }
                return LRESULT(0);
            }
            if IsZoomed(hwnd).as_bool() {
                let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                let mut info = MONITORINFO {
                    cbSize: size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if GetMonitorInfoW(monitor, &mut info).as_bool() {
                    params.rgrc[0] = info.rcWork;
                }
                return LRESULT(0);
            }
            // Remove the caption and the top border, keep a thin resize border
            // on the left, right and bottom.
            let frame = scaled_frame(hwnd);
            params.rgrc[0].left += frame;
            params.rgrc[0].right -= frame;
            params.rgrc[0].bottom -= frame;
            LRESULT(0)
        }
        WM_NCHITTEST => {
            // WM_NCCALCSIZE removes the standard frame, so the title-less
            // window needs its own resize hit zones at the edges.
            if with_shell_hwnd(hwnd, |shell| shell.fullscreen.is_some()).unwrap_or(false)
                || IsZoomed(hwnd).as_bool()
            {
                return LRESULT(HTCLIENT as isize);
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                return DefWindowProcW(hwnd, message, wparam, lparam);
            }
            let x = (lparam.0 & 0xffff) as i16 as i32;
            let y = ((lparam.0 >> 16) & 0xffff) as i16 as i32;
            let dpi = GetDpiForWindow(hwnd).max(96) as f64 / 96.0;
            let grip = ((FRAME_THICKNESS as f64 + 4.0) * dpi).round() as i32;
            let left = x >= rect.left && x < rect.left + grip;
            let right = x < rect.right && x >= rect.right - grip;
            let top = y >= rect.top && y < rect.top + grip;
            let bottom = y < rect.bottom && y >= rect.bottom - grip;
            let hit = if top && left {
                HTTOPLEFT
            } else if top && right {
                HTTOPRIGHT
            } else if bottom && left {
                HTBOTTOMLEFT
            } else if bottom && right {
                HTBOTTOMRIGHT
            } else if left {
                HTLEFT
            } else if right {
                HTRIGHT
            } else if top {
                HTTOP
            } else if bottom {
                HTBOTTOM
            } else {
                HTCLIENT
            };
            LRESULT(hit as isize)
        }
        WM_NCACTIVATE => LRESULT(1),
        WM_GETMINMAXINFO => {
            // Let the default handler fill in the tracking maxima first, then
            // only raise the minimum size.
            let result = DefWindowProcW(hwnd, message, wparam, lparam);
            let info = &mut *(lparam.0 as *mut MINMAXINFO);
            let dpi = GetDpiForWindow(hwnd).max(96) as f64 / 96.0;
            info.ptMinTrackSize.x = (620.0 * dpi) as i32;
            info.ptMinTrackSize.y = (460.0 * dpi) as i32;
            result
        }
        WM_SIZE => {
            let maximized = IsZoomed(hwnd).as_bool();
            let changed = with_shell_hwnd(hwnd, |shell| {
                let changed = shell.maximized != maximized;
                shell.maximized = maximized;
                shell.resize_webviews();
                changed
            })
            .unwrap_or(false);
            if changed {
                with_shell_hwnd(hwnd, |shell| shell.push_window_state());
            }
            LRESULT(0)
        }
        WM_ENTERSIZEMOVE => {
            with_shell_hwnd(hwnd, |shell| shell.in_size_move = true);
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_EXITSIZEMOVE => {
            with_shell_hwnd(hwnd, |shell| {
                shell.in_size_move = false;
                shell.geometry_generation = shell.geometry_generation.wrapping_add(1);
            });
            save_current_window_size(hwnd);
            LRESULT(0)
        }
        WM_DPICHANGED => {
            let new_dpi = ((wparam.0 >> 16) & 0xffff) as u32;
            let old_dpi = with_shell_hwnd(hwnd, |shell| shell.dpi).unwrap_or(0);
            if new_dpi == 0 || new_dpi == old_dpi {
                // Creating an additional WebView2 controller can cause Windows to
                // re-send the current DPI. Treat that as a no-op instead of moving
                // or resizing the window.
                debug_log(&format!(
                    "ignored duplicate WM_DPICHANGED dpi={new_dpi} (stored={old_dpi})"
                ));
                with_shell_hwnd(hwnd, |shell| shell.resize_webviews());
                return LRESULT(0);
            }
            let suggested = *(lparam.0 as *const RECT);
            let mut current = RECT::default();
            let (width, height) = if GetWindowRect(hwnd, &mut current).is_ok() && old_dpi >= 96 {
                let scale = new_dpi as f64 / old_dpi as f64;
                (
                    ((current.right - current.left) as f64 * scale).round() as i32,
                    ((current.bottom - current.top) as f64 * scale).round() as i32,
                )
            } else {
                (
                    suggested.right - suggested.left,
                    suggested.bottom - suggested.top,
                )
            };
            with_shell_hwnd(hwnd, |shell| {
                shell.dpi = new_dpi;
                shell.geometry_generation = shell.geometry_generation.wrapping_add(1);
            });
            let _ = SetWindowPos(
                hwnd,
                None,
                suggested.left,
                suggested.top,
                width,
                height,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
            with_shell_hwnd(hwnd, |shell| shell.resize_webviews());
            LRESULT(0)
        }
        WM_SETTINGCHANGE => {
            let setting = if lparam.0 == 0 {
                String::new()
            } else {
                PCWSTR::from_raw(lparam.0 as *const u16)
                    .to_string()
                    .unwrap_or_default()
            };
            if setting == "ImmersiveColorSet" {
                let dark = system_is_dark();
                crate::windows::on_system_theme_changed(dark);
            }
            LRESULT(0)
        }
        WM_TIMER => {
            let timer = wparam.0;
            if timer == SIDEBAR_TIMER_ID {
                with_shell_hwnd(hwnd, |shell| shell.tick_sidebar_animation());
                return LRESULT(0);
            }
            let request = with_shell_hwnd(hwnd, |shell| {
                let request = shell.timers.remove(&timer);
                if request.is_some() {
                    let _ = KillTimer(Some(shell.hwnd), timer);
                }
                request
            })
            .flatten();
            if let Some(request) = request {
                crate::windows::on_timer(request);
            }
            LRESULT(0)
        }
        WM_MOUSEMOVE => {
            let resizing = with_shell_hwnd(hwnd, |shell| {
                shell.resize_sidebar_from_cursor();
                shell.sidebar_resizing
            })
            .unwrap_or(false);
            if resizing {
                LRESULT(0)
            } else {
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
        }
        WM_LBUTTONUP => {
            let resizing = with_shell_hwnd(hwnd, |shell| {
                let was = shell.sidebar_resizing;
                if was {
                    shell.finish_sidebar_resize();
                }
                was
            })
            .unwrap_or(false);
            if resizing {
                LRESULT(0)
            } else {
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
        }
        WM_CLOSE => {
            crate::windows::on_window_should_close(win);
            LRESULT(0)
        }
        WM_SETFOCUS => {
            with_shell_hwnd(hwnd, |shell| shell.focus_active());
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_DESTROY => {
            save_current_window_size(hwnd);
            with_shell_hwnd(hwnd, |shell| {
                for (_, view) in std::mem::take(&mut shell.tabs) {
                    let _ = view.controller.Close();
                }
                for (id, _) in std::mem::take(&mut shell.timers) {
                    let _ = KillTimer(Some(hwnd), id);
                }
                let _ = KillTimer(Some(hwnd), SIDEBAR_TIMER_ID);
            });
            LRESULT(0)
        }
        WM_DROPFILES => {
            drop_files(win, wparam);
            LRESULT(0)
        }
        WM_COPYDATA => {
            activate_window(hwnd);
            receive_paths(win, lparam);
            LRESULT(0)
        }
        _ if message == WM_APP + MSG_RUN_DIALOG => {
            run_next_dialog(win, hwnd);
            LRESULT(0)
        }
        _ if message == WM_APP + MSG_FILE_CHANGED => {
            let tab = wparam.0 as u64;
            debug_log(&format!("file changed message for tab {tab}"));
            crate::windows::on_file_changed(win, tab);
            LRESULT(0)
        }
        _ if message == WM_APP + MSG_JS_RESULT => {
            drain_js_results(win);
            LRESULT(0)
        }
        _ if message == WM_APP + MSG_PENDING_ACTIONS => {
            crate::windows::process_pending_actions();
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

fn scaled_frame(hwnd: HWND) -> i32 {
    let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as f64 / 96.0;
    ((FRAME_THICKNESS as f64) * dpi).round() as i32
}

unsafe fn drop_files(win: u64, wparam: WPARAM) {
    let drop = HDROP(wparam.0 as *mut c_void);
    let count = DragQueryFileW(drop, u32::MAX, None);
    let mut paths = Vec::new();
    for index in 0..count {
        let length = DragQueryFileW(drop, index, None);
        if length == 0 {
            continue;
        }
        let mut buffer = vec![0u16; length as usize + 1];
        let written = DragQueryFileW(drop, index, Some(&mut buffer[..]));
        if written > 0 {
            let path = String::from_utf16_lossy(&buffer[..written as usize]);
            paths.push(files::normalize_path(&path));
        }
    }
    DragFinish(drop);
    if !paths.is_empty() {
        crate::windows::on_open_paths(win, paths);
    }
}

unsafe fn receive_paths(win: u64, lparam: LPARAM) {
    let data = &*(lparam.0 as *const COPYDATASTRUCT);
    if data.dwData != 1 || data.lpData.is_null() || data.cbData < 2 {
        return;
    }
    let units = std::slice::from_raw_parts(
        data.lpData as *const u16,
        data.cbData as usize / size_of::<u16>(),
    );
    let mut paths = Vec::new();
    for chunk in units.split(|unit| *unit == 0) {
        if chunk.is_empty() {
            continue;
        }
        let text = String::from_utf16_lossy(chunk);
        if !text.is_empty() {
            paths.push(files::normalize_path(&text));
        }
    }
    if !paths.is_empty() {
        crate::windows::on_open_paths(win, paths);
    }
}
