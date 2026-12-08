//! Markdown Viewer — a fast native Markdown and CSV reader and editor.
//!
//! Native shell: GTK 3 + WebKit2GTK, written in Rust. Rendering uses the
//! vendored marked, DOMPurify, KaTeX and Mermaid bundles (fully offline).

mod exporter;
mod files;
mod theme;
mod window;

use std::path::PathBuf;

use gtk::prelude::*;

pub const APP_NAME: &str = "Markdown Viewer";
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
                dir.join("../share/markdown-viewer/assets"),
                dir.join("../../assets"),
            ];
            for candidate in candidates {
                if candidate.join("index.html").is_file() {
                    return candidate;
                }
            }
        }
    }

    // Development builds (`cargo run`) know their manifest directory.
    if let Some(dir) = option_env!("CARGO_MANIFEST_DIR") {
        let candidate = PathBuf::from(dir).join("assets");
        if candidate.join("index.html").is_file() {
            return candidate;
        }
    }

    PathBuf::from("assets")
}

fn main() -> glib::ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--version" || arg == "-V") {
        println!("mdview {VERSION}");
        return glib::ExitCode::SUCCESS;
    }
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("mdview {VERSION}\n\nUsage: mdview [FILE]\n\nOpen a Markdown, CSV or TSV file.");
        return glib::ExitCode::SUCCESS;
    }

    let app = gtk::Application::new(Some(APP_ID), gio::ApplicationFlags::HANDLES_OPEN);
    let assets = assets_dir();
    let debug = std::env::var("MDVIEW_DEBUG")
        .map(|value| !value.is_empty() && value != "0")
        .unwrap_or(false);

    let current: std::rc::Rc<std::cell::RefCell<Option<window::SharedWindow>>> =
        std::rc::Rc::new(std::cell::RefCell::new(None));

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
        });
    }

    {
        let current = current.clone();
        let assets = assets.clone();
        app.connect_activate(move |app| {
            let win = ensure_window(app, &current, &assets, debug);
            win.borrow().window.present();
        });
    }

    {
        let current = current.clone();
        let assets = assets.clone();
        app.connect_open(move |app, files, _hint| {
            let win = ensure_window(app, &current, &assets, debug);
            win.borrow().window.present();
            match files.first().and_then(|file| file.path()) {
                Some(path) => window::Window::open_path(&win, path, true),
                None => window::Window::toast(&win, "Only local files can be opened", "error"),
            }
        });
    }

    app.run()
}

fn ensure_window(
    app: &gtk::Application,
    current: &std::rc::Rc<std::cell::RefCell<Option<window::SharedWindow>>>,
    assets: &std::path::Path,
    debug: bool,
) -> window::SharedWindow {
    if let Some(win) = current.borrow().as_ref() {
        return win.clone();
    }
    let win = window::Window::new(app, assets, debug);
    *current.borrow_mut() = Some(win.clone());

    let app = app.clone();
    win.borrow().window.connect_destroy(move |_| app.quit());

    win
}
