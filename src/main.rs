//! ESP — a fast native Markdown, CSV, todo.txt and Graphviz DOT reader and editor.
//!
//! Three native shells share the same offline web renderer and file handling:
//!
//! - Linux: GTK 3 + WebKit2GTK (`src/window.rs`)
//! - macOS: AppKit + WKWebView (`src/macos/`, written in Objective-C)
//! - Windows: Win32 + WebView2 (`src/windows/`, written in Rust)
//!
//! macOS and Windows share the document model in `src/desktop/`. Rendering uses
//! the vendored marked, DOMPurify, KaTeX and Mermaid bundles (fully offline).

#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod exporter;
mod files;
mod hexview;
mod jq;
mod session;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod desktop;

#[cfg(target_os = "linux")]
mod project;
#[cfg(target_os = "linux")]
mod theme;
#[cfg(target_os = "linux")]
mod window;

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "windows")]
mod windows;

use std::path::PathBuf;

#[cfg(target_os = "linux")]
use gtk::prelude::*;

pub const APP_NAME: &str = "ESP";
pub const APP_ID: &str = "io.mdtool.MarkdownViewer";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Locate the web assets both from a source checkout and from an install.
pub fn assets_dir() -> PathBuf {
    if let Some(value) = std::env::var_os("MDVIEW_ASSETS") {
        return PathBuf::from(value);
    }

    if let Ok(exe) = std::env::current_exe() {
        let exe = exe.canonicalize().unwrap_or(exe);
        if let Some(dir) = exe.parent() {
            let candidates = [
                dir.join("assets"),
                dir.join("../Resources/assets"),
                dir.join("../share/markdown-viewer/assets"),
                dir.join("../../assets"),
            ];
            for candidate in candidates {
                if candidate.join("index.html").is_file() {
                    return candidate.canonicalize().unwrap_or(candidate);
                }
            }
        }
    }

    // Development builds (`cargo run`) know their manifest directory.
    if let Some(dir) = option_env!("CARGO_MANIFEST_DIR") {
        let candidate = PathBuf::from(dir).join("assets");
        if candidate.join("index.html").is_file() {
            return candidate.canonicalize().unwrap_or(candidate);
        }
    }

    PathBuf::from("assets")
}

/// Handle `--version` / `--help`; returns true when the process should exit.
fn handle_cli(args: &[String]) -> bool {
    if args.iter().any(|arg| arg == "--version" || arg == "-V") {
        println!("mdview {VERSION}");
        return true;
    }
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!(
            "mdview {VERSION}\n\nUsage: mdview [FILE]\n\nOpen documents, source files and binary files (hex preview)."
        );
        return true;
    }
    false
}

/// Wayland has no global window coordinates, so GTK cannot save or restore a
/// window position there. Prefer XWayland when it is available; an explicit
/// `GDK_BACKEND` from the caller still wins.
#[cfg(target_os = "linux")]
fn prefer_x11_backend_for_window_placement() {
    if std::env::var_os("GDK_BACKEND").is_some() {
        return;
    }
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
    let x11 = std::env::var_os("DISPLAY").is_some_and(|value| !value.is_empty());
    if wayland && x11 {
        std::env::set_var("GDK_BACKEND", "x11");
    }
}

#[cfg(target_os = "linux")]
fn main() -> glib::ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if handle_cli(&args) {
        return glib::ExitCode::SUCCESS;
    }
    prefer_x11_backend_for_window_placement();

    let app = gtk::Application::new(Some(APP_ID), gio::ApplicationFlags::HANDLES_OPEN);
    let assets = assets_dir();
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);

    let windows: window::WindowRegistry = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));

    {
        let assets = assets.clone();
        app.connect_startup(move |app| {
            glib::set_application_name(APP_NAME);
            let icon = assets.join("icon.svg");
            if gtk::Window::set_default_icon_from_file(&icon).is_err() {
                if let Ok(pixbuf) = gdk_pixbuf::Pixbuf::from_file_at_scale(&icon, 96, 96, true) {
                    gtk::Window::set_default_icon(&pixbuf);
                }
            }
            app.set_accels_for_action("win.fullscreen", &["F11"]);
            app.set_accels_for_action("win.new-tab", &["<Primary>t"]);
            app.set_accels_for_action("win.new", &["<Primary>n"]);
            app.set_accels_for_action("win.open-folder", &["<Primary><Shift>o"]);
        });
    }

    {
        let windows = windows.clone();
        let assets = assets.clone();
        app.connect_activate(move |app| {
            let win = ensure_default_window(app, &windows, &assets, debug, true);
            window::Window::present_window(&win);
        });
    }

    {
        let windows = windows.clone();
        let assets = assets.clone();
        app.connect_open(move |app, files, _hint| {
            let paths: Vec<PathBuf> = files.iter().filter_map(|file| file.path()).collect();
            if paths.is_empty() {
                let win = ensure_default_window(app, &windows, &assets, debug, false);
                window::Window::present_window(&win);
                window::Window::toast(&win, "Only local files can be opened", "error");
                return;
            }

            let mut opened_default = false;
            for path in paths {
                if path.is_dir() {
                    open_project_window(app, &windows, &assets, debug, path);
                } else {
                    let win = ensure_default_window(app, &windows, &assets, debug, false);
                    if !opened_default {
                        window::Window::present_window(&win);
                        opened_default = true;
                    }
                    window::Window::open_path(&win, path);
                }
            }
        });
    }

    app.run()
}

/// Create (or return) the ordinary document window that is not tied to a
/// folder. Project windows are separate and never reuse this one.
#[cfg(target_os = "linux")]
fn ensure_default_window(
    app: &gtk::Application,
    windows: &window::WindowRegistry,
    assets: &std::path::Path,
    debug: bool,
    restore_session: bool,
) -> window::SharedWindow {
    if let Some(win) = windows
        .borrow()
        .iter()
        .find(|win| win.borrow().project.is_none())
        .cloned()
    {
        return win;
    }
    let win = window::Window::new(
        app,
        assets,
        debug,
        restore_session,
        std::rc::Rc::downgrade(windows),
    );
    register_window(app, windows, &win);
    win
}

/// Open a folder in its own window. Asking for a folder that is already open
/// presents the existing window instead of creating a second one.
#[cfg(target_os = "linux")]
pub fn open_project_window(
    app: &gtk::Application,
    windows: &window::WindowRegistry,
    assets: &std::path::Path,
    debug: bool,
    root: PathBuf,
) -> window::SharedWindow {
    let root = files::normalize_path(&root.to_string_lossy());
    if !root.is_dir() {
        let win = ensure_default_window(app, windows, assets, debug, false);
        window::Window::present_window(&win);
        window::Window::toast(
            &win,
            &format!("Folder not found: {}", root.display()),
            "error",
        );
        return win;
    }

    if let Some(win) = windows
        .borrow()
        .iter()
        .find(|win| win.borrow().project.as_deref() == Some(root.as_path()))
        .cloned()
    {
        window::Window::present_window(&win);
        return win;
    }

    let win =
        window::Window::new_project(app, assets, debug, root, std::rc::Rc::downgrade(windows));
    register_window(app, windows, &win);
    window::Window::present_window(&win);
    win
}

/// Keep the registry in sync and quit only once the last window is gone.
#[cfg(target_os = "linux")]
fn register_window(
    app: &gtk::Application,
    windows: &window::WindowRegistry,
    win: &window::SharedWindow,
) {
    windows.borrow_mut().push(win.clone());
    let windows = windows.clone();
    let this = win.clone();
    let app = app.clone();
    win.borrow().window.connect_destroy(move |_| {
        windows
            .borrow_mut()
            .retain(|win| !std::rc::Rc::ptr_eq(win, &this));
        if windows.borrow().is_empty() {
            app.quit();
        }
    });
}

#[cfg(target_os = "macos")]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if handle_cli(&args) {
        return;
    }
    let mut paths = Vec::new();
    let mut project = None;
    let mut index = 1;
    while index < args.len() {
        let arg = args[index].clone();
        if arg == "--project" {
            if let Some(folder) = args.get(index + 1) {
                project = Some(PathBuf::from(folder));
                index += 2;
                continue;
            }
        } else if !arg.starts_with('-') && !arg.is_empty() {
            paths.push(arg);
        }
        index += 1;
    }
    macos::main(paths, project);
}

#[cfg(target_os = "windows")]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if handle_cli(&args) {
        return;
    }
    let mut paths = Vec::new();
    let mut project = None;
    let mut index = 1;
    while index < args.len() {
        let arg = args[index].clone();
        if arg == "--project" {
            if let Some(folder) = args.get(index + 1) {
                project = Some(PathBuf::from(folder));
                index += 2;
                continue;
            }
        } else if !arg.starts_with('-') && !arg.is_empty() {
            paths.push(arg);
        }
        index += 1;
    }
    windows::main(paths, project);
}
