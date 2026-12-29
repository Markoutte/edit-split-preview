//! Native window: GTK 3 shell + tabbed WebKit2 documents + file/dialog bridge.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

use gtk::prelude::*;
use gtk::{gdk, gdk_pixbuf, gio, glib};
use javascriptcore::ValueExt;
use serde_json::{json, Value};
use webkit2gtk::SettingsExt as WebKitSettingsExt;
use webkit2gtk::{
    PermissionRequestExt as WebKitPermissionRequestExt,
    UserMediaPermissionRequestExt as WebKitUserMediaPermissionRequestExt,
};
use webkit2gtk::*;
use webkit2gtk::{
    CacheModel, ContextMenuAction, LoadEvent, NavigationPolicyDecision, PolicyDecisionType, WebView,
};

use crate::exporter::build_export;
use crate::files;
use crate::hexview;
use crate::session;
use crate::theme;
use crate::{APP_NAME, VERSION};
use base64::Engine as _;

pub type SharedWindow = Rc<RefCell<Window>>;
pub type WindowRegistry = Rc<RefCell<Vec<SharedWindow>>>;
/// The persistent workspace sidebar is not a document tab, so it gets its own
/// bridge id that never collides with tab ids (which start at 1).
const SIDEBAR_ID: u64 = 0;
type SaveThen = Option<Box<dyn FnOnce(bool)>>;
type ActionCallback = fn(&SharedWindow);

thread_local! {
    /// Persisted workspaces of every open Linux window, keyed by window id.
    static WINDOW_SESSIONS: RefCell<Vec<(u64, session::Session)>> =
        const { RefCell::new(Vec::new()) };
    static NEXT_WINDOW_ID: Cell<u64> = const { Cell::new(1) };
    static APP_QUITTING: Cell<bool> = const { Cell::new(false) };
}

fn write_window_sessions(windows: &[(u64, session::Session)]) {
    let ordered = windows
        .iter()
        .map(|(_, workspace)| workspace.clone())
        .collect::<Vec<_>>();
    session::save_windows(&ordered);
}

/// Pre-register restored workspaces before creating their native windows so an
/// early save from the first window cannot drop the others from the session.
pub fn seed_window_sessions(sessions: &[session::Session]) {
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        windows.clear();
        for (index, workspace) in sessions.iter().enumerate() {
            windows.push((index as u64 + 1, workspace.clone()));
        }
        windows.sort_by_key(|(id, _)| *id);
    });
}

fn allocate_window_id() -> u64 {
    NEXT_WINDOW_ID.with(|slot| {
        let value = slot.get();
        slot.set(value + 1);
        value
    })
}

fn register_window_session(id: u64, workspace: session::Session) {
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        if let Some(entry) = windows.iter_mut().find(|(window, _)| *window == id) {
            entry.1 = workspace;
        } else {
            windows.push((id, workspace));
        }
        windows.sort_by_key(|(window, _)| *window);
        write_window_sessions(&windows);
    });
}

fn update_window_session(id: u64, workspace: session::Session) {
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        if let Some(entry) = windows.iter_mut().find(|(window, _)| *window == id) {
            entry.1 = workspace;
            write_window_sessions(&windows);
        }
    });
}

/// Drop a closed window from the saved set unless it was the last window;
/// closing the last window is how the app exits, so its workspace survives.
fn forget_closed_window_session(id: u64) {
    if APP_QUITTING.with(|flag| flag.get()) {
        return;
    }
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        if windows.len() > 1 {
            windows.retain(|(window, _)| *window != id);
            write_window_sessions(&windows);
        }
    });
}

#[derive(Clone, Copy)]
struct WindowGeometry {
    width: i32,
    height: i32,
}

#[derive(Clone)]
enum PendingDoc {
    Path(PathBuf),
    DraftPath(PathBuf),
    /// A text or source file opened from a project folder. These always use the
    /// plain code view, even when the extension would otherwise be Markdown.
    CodePath(PathBuf),
    /// A binary or otherwise unsupported file opened in the read-only hex view.
    BinaryPath(PathBuf),
    Empty(&'static str),
}

fn pending_doc_for_path(path: &Path) -> PendingDoc {
    let rich = files::is_todoish(path)
        || files::is_dotish(path)
        || files::is_csvish(path)
        || files::is_markdownish(path)
        || files::is_htmlish(path)
        || files::is_document_viewer(path);
    if rich {
        PendingDoc::Path(path.to_path_buf())
    } else if files::is_probably_text_file(path) {
        PendingDoc::CodePath(path.to_path_buf())
    } else {
        PendingDoc::BinaryPath(path.to_path_buf())
    }
}

struct Companion {
    path: PathBuf,
    kind: &'static str,
    language: &'static str,
    encoding: String,
    eol: String,
    /// Last text read from or written to disk.
    text: String,
}

struct Tab {
    id: u64,
    webview: WebView,
    label: gtk::EventBox,
    title_label: gtk::Label,
    ready: bool,
    initialized: bool,
    pending: Option<PendingDoc>,
    path: Option<PathBuf>,
    /// Temporary backing file for an untitled document, created so the draft
    /// survives closing the app until the user saves it under a real name.
    draft_path: Option<PathBuf>,
    untitled_kind: &'static str,
    kind: &'static str,
    /// View mode remembered for this document. A new document inherits the
    /// mode of the previously active one.
    mode: String,
    language: &'static str,
    encoding: String,
    /// True for the single "preview" tab in a folder window: a new single-click
    /// replaces its document in place, while double-clicked files stay open.
    preview: bool,
    /// Pinned tabs stay at the front of the strip and cannot be closed by
    /// accident from their close button.
    pinned: bool,
    pin_icon: gtk::Image,
    close_button: gtk::Button,
    saved_text: String,
    eol: String,
    dirty: bool,
    has_doc: bool,
    monitor: Option<gio::FileMonitor>,
    monitor_source: Option<glib::SourceId>,
    missing_notified: bool,
    external_seen: Option<String>,
    /// A second file shown below an HTML page (usually CSS or JavaScript).
    companion: Option<Companion>,
    /// True while the second editor owns keyboard focus, so the native Save
    /// command can save that file instead of the main document.
    companion_focused: bool,
    /// Current slice of a binary tab, so reloads keep the user's position.
    hex_offset: u64,
    hex_length: u64,
    /// Native buffer for the binary view. Only a small window is sent to JS.
    hex_cache: Option<hexview::Cache>,
}

pub struct Window {
    pub window: gtk::ApplicationWindow,
    _header: gtk::HeaderBar,
    notebook: gtk::Notebook,
    /// Persistent sidebar WebView (Linux): owns the workspace tree so document
    /// tabs and their previews never repaint the sidebar.
    paned: gtk::Paned,
    sidebar: WebView,
    sidebar_ready: bool,
    sidebar_open: bool,
    sidebar_width: f64,
    sidebar_preferred_width: f64,
    sidebar_animating: bool,
    sidebar_anim_token: u64,
    /// Workspace TOCs published by document tabs, replayed to the sidebar.
    workspace_tocs: HashMap<String, Value>,
    save_button: gtk::Button,
    theme_button: gtk::Button,
    max_button: gtk::Button,
    menu: Option<gtk::Menu>,
    mode_box: gtk::Box,
    mode_buttons: HashMap<&'static str, gtk::ToggleButton>,
    actions: HashMap<&'static str, gio::SimpleAction>,
    css_provider: gtk::CssProvider,

    tabs: Vec<Tab>,
    next_tab_id: u64,
    session_ready: bool,

    assets: PathBuf,
    index_uri: String,
    debug: bool,
    system_theme: String,
    current_theme: String,
    mode: String,
    zoom: f64,

    saving: bool,
    dialog: Option<gtk::NativeDialog>,
    prompting: bool,
    closing: bool,
    force_close: bool,
    syncing_modes: bool,
    syncing_tabs: bool,
    tab_menu: Option<gtk::Menu>,
    geometry: WindowGeometry,

    window_id: u64,
    /// Folder roots shown in the workspace sidebar.
    roots: Vec<PathBuf>,
    windows: std::rc::Weak<RefCell<Vec<SharedWindow>>>,
}

/// Current X server timestamp, or `None` when the display is not X11.
fn x11_server_time<W: IsA<gtk::Widget>>(window: &W) -> Option<u32> {
    let display = window.display();
    if display.type_().name() != "GdkX11Display" {
        return None;
    }
    let gdk_window = window.window()?;
    extern "C" {
        fn gdk_x11_get_server_time(window: *mut std::ffi::c_void) -> u32;
    }
    use glib::translate::ToGlibPtr;
    let pointer: *mut std::ffi::c_void =
        ToGlibPtr::<*mut gdk::ffi::GdkWindow>::to_glib_none(&gdk_window)
            .0
            .cast();
    Some(unsafe { gdk_x11_get_server_time(pointer) })
}

impl Window {
    pub fn new(
        app: &gtk::Application,
        assets: &Path,
        debug: bool,
        initial: session::Session,
        windows: std::rc::Weak<RefCell<Vec<SharedWindow>>>,
    ) -> SharedWindow {
        Window::build(app, assets, debug, initial, windows)
    }

    fn build(
        app: &gtk::Application,
        assets: &Path,
        debug: bool,
        initial: session::Session,
        windows: std::rc::Weak<RefCell<Vec<SharedWindow>>>,
    ) -> SharedWindow {
        let window_id = allocate_window_id();
        let initial_sidebar_open = initial.sidebar_open;
        let roots = initial
            .roots
            .iter()
            .map(|root| crate::files::normalize_path(&root.to_string_lossy()))
            .collect::<Vec<_>>();
        let system_theme = detect_system_theme();
        let saved_geometry = initial
            .frame
            .filter(|frame| frame[2] > 0.0 && frame[3] > 0.0)
            .map(|frame| WindowGeometry {
                width: frame[2].round().min(10000.0) as i32,
                height: frame[3].round().min(10000.0) as i32,
            })
            .or_else(load_saved_window_geometry)
            .unwrap_or(WindowGeometry {
                width: 1180,
                height: 800,
            });
        let window = gtk::ApplicationWindow::new(app);
        window.set_default_size(saved_geometry.width, saved_geometry.height);
        window.set_size_request(620, 460);
        window.set_title(APP_NAME);
        window.style_context().add_class("flat-window");

        let notebook = gtk::Notebook::new();
        notebook.style_context().add_class("doc-tabs");
        notebook.set_scrollable(true);
        notebook.set_show_border(false);
        notebook.set_show_tabs(false);
        notebook.set_hexpand(true);
        notebook.set_vexpand(true);

        let header = gtk::HeaderBar::new();
        header.set_show_close_button(false);
        header.style_context().add_class("flat-header");

        let new_tab_button = header_button("tab-new-symbolic", "New file (Ctrl+T)");
        header.pack_start(&new_tab_button);
        let open_button = header_button("document-open-symbolic", "Open file (Ctrl+O)");
        header.pack_start(&open_button);
        let save_button = header_button("document-save-symbolic", "Save (Ctrl+S)");
        save_button.set_sensitive(false);
        header.pack_start(&save_button);

        let controls = gtk::Box::new(gtk::Orientation::Horizontal, 2);
        controls.style_context().add_class("window-controls");
        let min_button = window_chip("window-minimize-symbolic", "Minimize", None);
        let max_button = window_chip("window-maximize-symbolic", "Maximize", None);
        let close_button = window_chip("window-close-symbolic", "Close", Some("close-chip"));
        controls.pack_start(&min_button, false, false, 0);
        controls.pack_start(&max_button, false, false, 0);
        controls.pack_start(&close_button, false, false, 0);
        header.pack_end(&controls);

        let menu_image =
            gtk::Image::from_icon_name(Some("open-menu-symbolic"), gtk::IconSize::Button);
        let menu_button = gtk::MenuButton::builder()
            .image(&menu_image)
            .tooltip_text("Menu")
            .focus_on_click(false)
            .relief(gtk::ReliefStyle::None)
            .build();
        header.pack_end(&menu_button);

        let theme_button = header_button(
            "weather-clear-night-symbolic",
            "Toggle light / dark theme (Ctrl+Shift+D)",
        );
        header.pack_end(&theme_button);

        let mode_box = gtk::Box::new(gtk::Orientation::Horizontal, 0);
        mode_box.style_context().add_class("view-mode-group");
        mode_box.set_valign(gtk::Align::Center);
        mode_box.set_margin_top(6);
        mode_box.set_margin_bottom(6);

        let mut mode_buttons = HashMap::new();
        for (mode, label, tooltip, extra) in [
            (
                "edit",
                "Edit",
                "Editor only (Ctrl+1)",
                Some("view-mode-first"),
            ),
            ("split", "Split", "Split view (Ctrl+2)", None),
            (
                "preview",
                "Preview",
                "Preview only (Ctrl+3)",
                Some("view-mode-last"),
            ),
        ] {
            let button = gtk::ToggleButton::with_label(label);
            button.style_context().add_class("view-mode");
            if let Some(extra) = extra {
                button.style_context().add_class(extra);
            }
            button.set_tooltip_text(Some(tooltip));
            button.set_focus_on_click(false);
            mode_box.pack_start(&button, false, false, 0);
            mode_buttons.insert(mode, button);
        }
        header.set_custom_title(Some(&mode_box));
        // The shared web UI draws the header and tabs; the GTK window itself
        // becomes a plain title-less surface.
        window.set_decorated(false);
        window.set_titlebar(None::<&gtk::Widget>);

        let css_provider = gtk::CssProvider::new();
        if let Some(screen) = gdk::Screen::default() {
            gtk::StyleContext::add_provider_for_screen(
                &screen,
                &css_provider,
                gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
            );
        }

        let index_uri = files::file_uri(&assets.join("index.html"));

        let sidebar = Window::build_webview_with(&system_theme, 1.0, debug);
        if let Ok(rgba) = gdk::RGBA::parse(sidebar_background_color(&system_theme)) {
            sidebar.set_background_color(&rgba);
        }
        sidebar.set_size_request(0, -1);
        sidebar.set_hexpand(false);
        sidebar.set_vexpand(true);
        sidebar.set_visible(true);
        let paned = gtk::Paned::new(gtk::Orientation::Horizontal);
        paned.style_context().add_class("doc-shell");
        paned.set_hexpand(true);
        paned.set_vexpand(true);

        let shared = Rc::new(RefCell::new(Window {
            window: window.clone(),
            _header: header.clone(),
            notebook: notebook.clone(),
            paned: paned.clone(),
            sidebar: sidebar.clone(),
            sidebar_ready: false,
            sidebar_open: initial_sidebar_open,
            sidebar_width: if initial_sidebar_open { 260.0 } else { 0.0 },
            sidebar_preferred_width: 260.0,
            sidebar_animating: false,
            sidebar_anim_token: 0,
            workspace_tocs: HashMap::new(),
            save_button: save_button.clone(),
            theme_button: theme_button.clone(),
            max_button: max_button.clone(),
            menu: None,
            mode_box: mode_box.clone(),
            mode_buttons,
            actions: HashMap::new(),
            css_provider,
            tabs: Vec::new(),
            next_tab_id: 1,
            session_ready: false,
            assets: assets.to_path_buf(),
            index_uri,
            debug,
            system_theme: system_theme.clone(),
            current_theme: system_theme,
            mode: "split".to_string(),
            zoom: 1.0,
            saving: false,
            dialog: None,
            prompting: false,
            closing: false,
            force_close: false,
            syncing_modes: false,
            syncing_tabs: false,
            tab_menu: None,
            geometry: saved_geometry,
            window_id,
            roots,
            windows,
        }));

        Window::wire_sidebar(&shared);
        {
            let weak = Rc::downgrade(&shared);
            paned.connect_notify_local(Some("position"), move |paned, _| {
                let position = paned.position().max(0) as f64;
                if let Some(win) = weak.upgrade() {
                    let mut state = win.borrow_mut();
                    if state.sidebar_open && !state.sidebar_animating {
                        state.sidebar_width = position;
                        if position >= 120.0 {
                            state.sidebar_preferred_width = position;
                        }
                    }
                }
            });
        }

        {
            let weak = Rc::downgrade(&shared);
            new_tab_button.connect_clicked(move |_| {
                if let Some(win) = weak.upgrade() {
                    Window::new_document(&win, "markdown");
                }
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            open_button.connect_clicked(move |_| {
                if let Some(win) = weak.upgrade() {
                    Window::ask_open(&win);
                }
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            save_button.connect_clicked(move |_| {
                if let Some(win) = weak.upgrade() {
                    Window::request_save(&win, false, None);
                }
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            theme_button.connect_clicked(move |_| {
                if let Some(win) = weak.upgrade() {
                    Window::js_call_active(&win, "toggleTheme", None);
                }
            });
        }
        {
            let window = window.clone();
            min_button.connect_clicked(move |_| window.iconify());
        }
        {
            let weak = Rc::downgrade(&shared);
            max_button.connect_clicked(move |_| {
                if let Some(win) = weak.upgrade() {
                    Window::toggle_maximize(&win);
                }
            });
        }
        {
            let window = window.clone();
            close_button.connect_clicked(move |_| window.close());
        }
        {
            let weak = Rc::downgrade(&shared);
            window.connect_window_state_event(move |_, event| {
                if event.changed_mask().contains(gdk::WindowState::MAXIMIZED) {
                    if let Some(win) = weak.upgrade() {
                        Window::update_max_button(&win, event.new_window_state());
                    }
                }
                glib::Propagation::Proceed
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            window.connect_configure_event(move |window, _| {
                if !window_maximized_or_fullscreen(window) {
                    // Use the GtkWindow size instead of the configure event
                    // geometry: under client-side decorations the event includes
                    // the titlebar, so restoring it with set_default_size()
                    // makes the window grow on every launch. Wayland does not
                    // expose global window coordinates, so only the size is
                    // persisted.
                    let (width, height) = window.size();
                    if width > 0 && height > 0 {
                        if let Some(win) = weak.upgrade() {
                            let mut state = win.borrow_mut();
                            state.geometry.width = width;
                            state.geometry.height = height;
                        }
                    }
                }
                false
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            for (mode, button) in shared.borrow().mode_buttons.clone() {
                let weak = weak.clone();
                button.connect_clicked(move |button| {
                    let Some(win) = weak.upgrade() else {
                        return;
                    };
                    if win.borrow().syncing_modes {
                        return;
                    }
                    if !button.is_active() {
                        win.borrow_mut().syncing_modes = true;
                        button.set_active(true);
                        win.borrow_mut().syncing_modes = false;
                    }
                    if !Window::active_has_doc(&win) {
                        return;
                    }
                    Window::apply_view_mode(&win, mode);
                });
            }
        }
        {
            let weak = Rc::downgrade(&shared);
            notebook.connect_switch_page(move |_, _, _| {
                if let Some(win) = weak.upgrade() {
                    Window::save_session(&win);
                    let weak = Rc::downgrade(&win);
                    glib::idle_add_local_once(move || {
                        if let Some(win) = weak.upgrade() {
                            Window::on_tab_activated(&win);
                        }
                    });
                }
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            notebook.connect_page_reordered(move |_, child, page_num| {
                if let Some(win) = weak.upgrade() {
                    Window::on_page_reordered(&win, child, page_num as usize);
                }
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            window.connect_delete_event(move |_, _| {
                let Some(win) = weak.upgrade() else {
                    return glib::Propagation::Proceed;
                };
                Window::on_delete(&win)
            });
        }
        {
            let weak = Rc::downgrade(&shared);
            window.connect_destroy(move |_| {
                if let Some(win) = weak.upgrade() {
                    save_window_geometry(&win);
                    Window::save_session(&win);
                    let window_id = win.borrow().window_id;
                    forget_closed_window_session(window_id);
                    let ids: Vec<u64> = win.borrow().tabs.iter().map(|tab| tab.id).collect();
                    for id in ids {
                        Window::unwatch_tab(&win, id);
                    }
                }
            });
        }

        Window::create_actions(&shared);
        Window::build_menu(&shared);
        paned.pack1(&sidebar, false, false);
        paned.pack2(&notebook, true, false);
        paned.set_position(260);
        window.add(&paned);
        {
            let (view, uri) = {
                let state = shared.borrow();
                (state.sidebar.clone(), state.index_uri.clone())
            };
            view.load_uri(&uri);
        }

        let restored = initial;
        if restored.paths.is_empty() {
            Window::add_tab(&shared, None, true, false);
        } else {
            for (index, path) in restored.paths.iter().enumerate() {
                let pending = if files::is_draft_path(path) {
                    PendingDoc::DraftPath(path.clone())
                } else {
                    pending_doc_for_path(path)
                };
                let id = Window::add_tab(&shared, Some(pending), false, false);
                let restored_mode = restored
                    .modes
                    .get(index)
                    .and_then(|mode| mode.as_deref())
                    .filter(|mode| matches!(*mode, "edit" | "split" | "preview"))
                    .map(str::to_string);
                if files::is_draft_path(path) {
                    let kind = restored
                        .kinds
                        .get(index)
                        .and_then(|kind| kind.as_deref())
                        .map(|kind| files::document_kind_from_wire(Some(kind)))
                        .unwrap_or_else(|| files::document_kind(Some(path)));
                    if let Some(tab) = shared.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id)
                    {
                        tab.kind = kind;
                        tab.untitled_kind = kind;
                    }
                }
                if let Some(mode) = restored_mode {
                    if let Some(tab) = shared.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id)
                    {
                        tab.mode = mode;
                    }
                }
            }
            {
                let mut state = shared.borrow_mut();
                for (index, tab) in state.tabs.iter_mut().enumerate() {
                    tab.pinned = restored.pinned.get(index).copied().unwrap_or(false);
                }
                state.tabs.sort_by_key(|tab| !tab.pinned);
            }
            for id in shared
                .borrow()
                .tabs
                .iter()
                .map(|tab| tab.id)
                .collect::<Vec<_>>()
            {
                Window::update_tab_label(&shared, id);
            }
            Window::sync_notebook_order(&shared);
            let active = restored.active.min(restored.paths.len().saturating_sub(1));
            let active_id = restored.paths.get(active).and_then(|path| {
                shared
                    .borrow()
                    .tabs
                    .iter()
                    .find(|tab| {
                        tab.path.as_deref() == Some(path.as_path())
                            || tab.draft_path.as_deref() == Some(path.as_path())
                    })
                    .map(|tab| tab.id)
            });
            let page = active_id
                .and_then(|id| Window::tab_index(&shared, id))
                .unwrap_or(0);
            notebook.set_current_page(Some(page as u32));
        }

        let active_mode = Window::active_tab_mode(&shared);
        shared.borrow_mut().mode = active_mode.clone();
        Window::apply_chrome_theme(&shared);
        Window::sync_mode_buttons(&shared, &active_mode);
        Window::update_title(&shared);
        Window::update_chrome_state(&shared);
        Window::sync_theme_button(&shared, &shared.borrow().current_theme.clone());

        window.show_all();
        if !shared.borrow().sidebar_open {
            let (paned, sidebar) = {
                let state = shared.borrow();
                (state.paned.clone(), state.sidebar.clone())
            };
            paned.set_position(0);
            sidebar.set_visible(false);
        }
        Window::update_tab_bar(&shared);
        Window::focus_active(&shared);
        {
            let (window_id, workspace) = {
                let state = shared.borrow();
                (state.window_id, Window::workspace_session(&state))
            };
            register_window_session(window_id, workspace);
        }
        shared.borrow_mut().session_ready = true;
        Window::save_session(&shared);

        shared
    }

    fn workspace_session(state: &Window) -> session::Session {
        let current = state.notebook.current_page().map(|page| page as usize);
        let current_id = current.and_then(|index| state.tabs.get(index).map(|tab| tab.id));
        let documents = state
            .tabs
            .iter()
            .filter(|tab| tab.has_doc || tab.path.is_some() || tab.draft_path.is_some())
            .collect::<Vec<_>>();
        let active = current_id
            .and_then(|id| documents.iter().position(|tab| tab.id == id))
            .unwrap_or(0);
        let paths = documents
            .iter()
            .filter_map(|tab| tab.path.clone().or_else(|| tab.draft_path.clone()))
            .collect::<Vec<_>>();
        let pinned = documents.iter().map(|tab| tab.pinned).collect::<Vec<_>>();
        let kinds = documents
            .iter()
            .map(|tab| {
                if tab.path.is_none() && tab.draft_path.is_some() {
                    Some(tab.untitled_kind.to_string())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        let modes = documents
            .iter()
            .map(|tab| Some(tab.mode.clone()))
            .collect::<Vec<_>>();
        let frame = if state.geometry.width > 0 && state.geometry.height > 0 {
            Some([
                0.0,
                0.0,
                state.geometry.width as f64,
                state.geometry.height as f64,
            ])
        } else {
            None
        };
        session::Session {
            paths,
            active,
            roots: state.roots.clone(),
            pinned,
            kinds,
            modes,
            frame,
            sidebar_open: state.sidebar_open,
        }
    }

    /// Remember the ordered document tabs, workspace roots and active item.
    fn save_session(win: &SharedWindow) {
        if !win.borrow().session_ready {
            return;
        }
        let (window_id, workspace) = {
            let state = win.borrow();
            (state.window_id, Window::workspace_session(&state))
        };
        update_window_session(window_id, workspace);
    }

    // ------------------------------------------------------------------
    // Tabs
    // ------------------------------------------------------------------
    fn active_index(win: &SharedWindow) -> Option<usize> {
        let (notebook, len) = {
            let state = win.borrow();
            (state.notebook.clone(), state.tabs.len())
        };
        let index = notebook.current_page()? as usize;
        if index < len {
            Some(index)
        } else {
            None
        }
    }

    fn active_id(win: &SharedWindow) -> Option<u64> {
        let index = Window::active_index(win)?;
        win.borrow().tabs.get(index).map(|tab| tab.id)
    }

    fn tab_index(win: &SharedWindow, id: u64) -> Option<usize> {
        win.borrow().tabs.iter().position(|tab| tab.id == id)
    }

    fn active_has_doc(win: &SharedWindow) -> bool {
        Window::active_index(win)
            .and_then(|index| win.borrow().tabs.get(index).map(|tab| tab.has_doc))
            .unwrap_or(false)
    }

    fn tab_name(tab: &Tab) -> String {
        if let Some(path) = &tab.path {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "Untitled".to_string())
        } else if tab.has_doc {
            files::default_untitled_name(tab.untitled_kind).to_string()
        } else {
            "Welcome".to_string()
        }
    }

    fn build_webview(win: &SharedWindow) -> WebView {
        let (theme, zoom, debug) = {
            let state = win.borrow();
            (state.current_theme.clone(), state.zoom, state.debug)
        };
        Window::build_webview_with(&theme, zoom, debug)
    }

    fn build_webview_with(theme: &str, zoom: f64, debug: bool) -> WebView {
        let webview = WebView::new();
        webview.set_hexpand(true);
        webview.set_vexpand(true);
        if let Some(context) = webview.context() {
            context.set_cache_model(CacheModel::DocumentViewer);
        }
        if let Some(settings) = WebViewExt::settings(&webview) {
            settings.set_allow_file_access_from_file_urls(true);
            settings.set_enable_html5_local_storage(true);
            settings.set_enable_smooth_scrolling(true);
            settings.set_enable_developer_extras(debug);
            settings.set_enable_write_console_messages_to_stdout(debug);
            settings.set_javascript_can_access_clipboard(true);
            settings.set_enable_media_stream(true);
            // The default is native Wayland now, where WebKit's compositing is
            // smooth. If a caller explicitly forces the X11 backend on a Wayland
            // session, WebKit's accelerated compositing path measured several
            // milliseconds slower per scroll frame, so use software rendering.
            let forced_x11 = std::env::var("GDK_BACKEND")
                .map(|value| value == "x11")
                .unwrap_or(false);
            if forced_x11 && std::env::var_os("WAYLAND_DISPLAY").is_some() {
                settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
            }
        }
        webview.connect_permission_request(|_, request| {
            if let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() {
                if media.is_for_audio_device() && !media.is_for_video_device() {
                    media.allow();
                    return true;
                }
            }
            false
        });
        if let Ok(rgba) = gdk::RGBA::parse(background_color(theme)) {
            webview.set_background_color(&rgba);
        }
        webview.set_zoom_level(zoom);
        webview
    }

    fn set_sidebar_open(win: &SharedWindow, open: bool, animate: bool) {
        let (paned, sidebar, token, from, to) = {
            let mut state = win.borrow_mut();
            if state.sidebar_open == open {
                return;
            }
            state.sidebar_open = open;
            state.sidebar_anim_token = state.sidebar_anim_token.wrapping_add(1);
            state.sidebar_animating = animate;
            let from = state.sidebar_width;
            let to = if open {
                state.sidebar_preferred_width.max(120.0)
            } else {
                0.0
            };
            (
                state.paned.clone(),
                state.sidebar.clone(),
                state.sidebar_anim_token,
                from,
                to,
            )
        };
        Window::save_session(win);
        let broadcast = |open: bool| {
            let ids: Vec<u64> = win.borrow().tabs.iter().map(|tab| tab.id).collect();
            for tab_id in ids {
                Window::js_call_tab(
                    win,
                    tab_id,
                    "setSidebarOpen",
                    Some(json!({"open": open})),
                );
            }
        };
        let broadcast_animating = |animating: bool| {
            let ids: Vec<u64> = win.borrow().tabs.iter().map(|tab| tab.id).collect();
            for tab_id in ids {
                Window::js_call_tab(
                    win,
                    tab_id,
                    "setSidebarAnimating",
                    Some(json!({"animating": animating})),
                );
            }
        };
        if open || !animate {
            broadcast(open);
        }
        if animate {
            broadcast_animating(true);
        }
        if !animate {
            let mut state = win.borrow_mut();
            state.sidebar_width = to;
            state.sidebar_animating = false;
            drop(state);
            if open {
                sidebar.set_visible(true);
                paned.set_position(to.round() as i32);
            } else {
                paned.set_position(0);
                sidebar.set_visible(false);
                Window::focus_active(win);
            }
            return;
        }
        if open {
            sidebar.set_visible(true);
            paned.set_position(from.round().max(0.0) as i32);
        }
        let weak = Rc::downgrade(win);
        let start = std::time::Instant::now();
        let anim_sidebar = sidebar.clone();
        paned.add_tick_callback(move |paned, _clock| {
            let Some(win) = weak.upgrade() else {
                return glib::ControlFlow::Break;
            };
            if win.borrow().sidebar_anim_token != token {
                return glib::ControlFlow::Break;
            }
            let t = (start.elapsed().as_secs_f64() / 0.18).min(1.0);
            let width = from + (to - from) * t;
            let done = t >= 1.0;
            {
                let mut state = win.borrow_mut();
                state.sidebar_width = if done { to } else { width };
                if done {
                    state.sidebar_animating = false;
                }
            }
            if done {
                let ids: Vec<u64> =
                    win.borrow().tabs.iter().map(|tab| tab.id).collect();
                if open {
                    paned.set_position(to.round() as i32);
                } else {
                    paned.set_position(0);
                    anim_sidebar.set_visible(false);
                    for tab_id in ids.iter().copied() {
                        Window::js_call_tab(
                            &win,
                            tab_id,
                            "setSidebarOpen",
                            Some(json!({"open": false})),
                        );
                    }
                    Window::focus_active(&win);
                }
                for tab_id in ids {
                    Window::js_call_tab(
                        &win,
                        tab_id,
                        "setSidebarAnimating",
                        Some(json!({"animating": false})),
                    );
                }
                glib::ControlFlow::Break
            } else {
                paned.set_position(width.round().max(0.0) as i32);
                glib::ControlFlow::Continue
            }
        });
    }

    fn wire_sidebar(win: &SharedWindow) {
        let (sidebar, index_uri) = {
            let state = win.borrow();
            (state.sidebar.clone(), state.index_uri.clone())
        };
        if let Some(manager) = sidebar.user_content_manager() {
            manager.register_script_message_handler("bridge");
            let weak = Rc::downgrade(win);
            manager.connect_script_message_received(Some("bridge"), move |_, result| {
                if let Some(win) = weak.upgrade() {
                    Window::on_bridge_message(&win, SIDEBAR_ID, result);
                }
            });
        }
        {
            let weak = Rc::downgrade(win);
            let expected_uri = index_uri.clone();
            sidebar.connect_load_changed(move |view, event| {
                if event != LoadEvent::Finished {
                    return;
                }
                let Some(win) = weak.upgrade() else {
                    return;
                };
                let uri = view.uri().map(|value| value.to_string()).unwrap_or_default();
                if uri != expected_uri {
                    return;
                }
                win.borrow_mut().sidebar_ready = true;
                Window::send_init_sidebar(&win);
            });
        }
        {
            let weak = Rc::downgrade(win);
            sidebar.connect_load_failed(move |_, _, failing_uri, error| {
                if failing_uri.starts_with("file://") {
                    if let Some(win) = weak.upgrade() {
                        Window::show_error(
                            &win,
                            crate::i18n::tr("The interface could not be loaded"),
                            &format!("{failing_uri}\n\n{}", error.message()),
                        );
                    }
                }
                true
            });
        }
        {
            let weak = Rc::downgrade(win);
            let expected_uri = index_uri.clone();
            sidebar.connect_decide_policy(move |_, decision, decision_type| {
                if decision_type != PolicyDecisionType::NavigationAction {
                    return false;
                }
                let Some(win) = weak.upgrade() else {
                    return false;
                };
                let Some(navigation) = decision.clone().downcast::<NavigationPolicyDecision>().ok()
                else {
                    return false;
                };
                let uri = navigation
                    .navigation_action()
                    .and_then(|action| action.request())
                    .and_then(|request| request.uri())
                    .map(|uri| uri.to_string())
                    .unwrap_or_default();
                if uri == "about:srcdoc" || uri == "about:blank" {
                    return false;
                }
                if uri == expected_uri {
                    if win.borrow().sidebar_ready {
                        decision.ignore();
                        return true;
                    }
                    return false;
                }
                if uri.starts_with(&format!("{expected_uri}#")) {
                    return false;
                }
                decision.ignore();
                true
            });
        }
        sidebar.connect_context_menu(|_, menu, _, _| {
            for item in menu.items() {
                let blocked = matches!(
                    item.stock_action(),
                    ContextMenuAction::Reload
                        | ContextMenuAction::Stop
                        | ContextMenuAction::GoBack
                        | ContextMenuAction::GoForward
                        | ContextMenuAction::OpenLinkInNewWindow
                        | ContextMenuAction::OpenFrameInNewWindow
                        | ContextMenuAction::OpenImageInNewWindow
                );
                if blocked {
                    menu.remove(&item);
                }
            }
            false
        });
    }

    fn build_tab_label(
        win: &SharedWindow,
        id: u64,
    ) -> (gtk::EventBox, gtk::Label, gtk::Image, gtk::Button) {
        let event_box = gtk::EventBox::new();
        event_box.set_visible_window(false);
        event_box.add_events(gdk::EventMask::BUTTON_PRESS_MASK);
        let label_box = gtk::Box::new(gtk::Orientation::Horizontal, 6);
        label_box.style_context().add_class("tab-label");
        event_box.add(&label_box);
        let pin_icon = gtk::Image::from_icon_name(Some("view-pin-symbolic"), gtk::IconSize::Menu);
        pin_icon.set_pixel_size(12);
        pin_icon.style_context().add_class("tab-pin");
        pin_icon.set_tooltip_text(Some("Pinned tab"));
        pin_icon.set_no_show_all(true);
        label_box.pack_start(&pin_icon, false, false, 0);

        let title = gtk::Label::new(None);
        title.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
        title.set_max_width_chars(32);
        title.set_width_chars(16);
        title.set_xalign(0.0);
        label_box.pack_start(&title, false, false, 0);

        let close = gtk::Button::new();
        let image = gtk::Image::from_icon_name(Some("window-close-symbolic"), gtk::IconSize::Menu);
        close.set_image(Some(&image));
        close.set_relief(gtk::ReliefStyle::None);
        close.set_focus_on_click(false);
        close.set_tooltip_text(Some("Close tab"));
        close.style_context().add_class("tab-close");
        let weak = Rc::downgrade(win);
        close.connect_clicked(move |_| {
            if let Some(win) = weak.upgrade() {
                Window::close_tab_by_id(&win, id);
            }
        });
        label_box.pack_start(&close, false, false, 0);

        let weak = Rc::downgrade(win);
        event_box.connect_button_press_event(move |_, event| {
            if event.button() == 3 {
                if let Some(win) = weak.upgrade() {
                    Window::show_tab_context_menu(&win, id, event);
                    return glib::Propagation::Stop;
                }
            }
            glib::Propagation::Proceed
        });

        event_box.show_all();
        pin_icon.hide();
        (event_box, title, pin_icon, close)
    }

    fn add_tab(
        win: &SharedWindow,
        pending: Option<PendingDoc>,
        activate: bool,
        preview: bool,
    ) -> u64 {
        let webview = Window::build_webview(win);
        let id = {
            let mut state = win.borrow_mut();
            let id = state.next_tab_id;
            state.next_tab_id += 1;
            id
        };
        let inherited_mode = {
            let state = win.borrow();
            let active_index = state.notebook.current_page().map(|index| index as usize);
            active_index
                .and_then(|index| state.tabs.get(index))
                .map(|tab| tab.mode.clone())
                .or_else(|| state.tabs.last().map(|tab| tab.mode.clone()))
                .unwrap_or_else(|| state.mode.clone())
        };
        let (label, title_label, pin_icon, close_button) = Window::build_tab_label(win, id);
        let (path, draft_path, has_doc, pending, untitled_kind, kind, language) = match pending {
            Some(PendingDoc::Path(path)) => {
                let kind = files::document_kind(Some(&path));
                (
                    Some(path.clone()),
                    None,
                    true,
                    Some(PendingDoc::Path(path.clone())),
                    kind,
                    kind,
                    files::language_for(&path),
                )
            }
            Some(PendingDoc::DraftPath(path)) => {
                let kind = files::document_kind(Some(&path));
                (
                    None,
                    Some(path.clone()),
                    true,
                    Some(PendingDoc::DraftPath(path)),
                    kind,
                    kind,
                    "text",
                )
            }
            Some(PendingDoc::CodePath(path)) => (
                Some(path.clone()),
                None,
                true,
                Some(PendingDoc::CodePath(path.clone())),
                "code",
                "code",
                files::language_for(&path),
            ),
            Some(PendingDoc::BinaryPath(path)) => (
                Some(path.clone()),
                None,
                true,
                Some(PendingDoc::BinaryPath(path.clone())),
                "binary",
                "binary",
                "text",
            ),
            Some(PendingDoc::Empty(kind)) => (
                None,
                files::create_draft(kind),
                true,
                Some(PendingDoc::Empty(kind)),
                kind,
                kind,
                "text",
            ),
            None => (None, None, false, None, "markdown", "markdown", "text"),
        };

        {
            let mut state = win.borrow_mut();
            state.tabs.push(Tab {
                id,
                webview: webview.clone(),
                label: label.clone(),
                title_label,
                ready: false,
                initialized: false,
                pending,
                path,
                draft_path,
                untitled_kind,
                kind,
                mode: inherited_mode,
                language,
                encoding: "utf-8".to_string(),
                preview,
                pinned: false,
                pin_icon,
                close_button,
                saved_text: String::new(),
                eol: "\n".to_string(),
                dirty: false,
                has_doc,
                monitor: None,
                monitor_source: None,
                missing_notified: false,
                external_seen: None,
                companion: None,
                companion_focused: false,
                hex_offset: 0,
                hex_length: hexview::window_bytes(),
                hex_cache: None,
            });
        }
        Window::update_tab_label(win, id);

        let notebook = win.borrow().notebook.clone();
        let page = notebook.append_page(&webview, Some(&label));
        notebook.set_tab_reorderable(&webview, true);
        webview.show_all();
        label.show_all();
        Window::update_tab_bar(win);
        if activate {
            notebook.set_current_page(Some(page));
        }

        Window::wire_tab(win, id);
        let index_uri = win.borrow().index_uri.clone();
        webview.load_uri(&index_uri);

        if activate {
            Window::on_tab_activated(win);
        }
        Window::save_session(win);
        id
    }

    fn wire_tab(win: &SharedWindow, id: u64) {
        let (webview, index_uri) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            (tab.webview.clone(), state.index_uri.clone())
        };

        if let Some(manager) = webview.user_content_manager() {
            manager.register_script_message_handler("bridge");
            let weak = Rc::downgrade(win);
            manager.connect_script_message_received(Some("bridge"), move |_, result| {
                if let Some(win) = weak.upgrade() {
                    Window::on_bridge_message(&win, id, result);
                }
            });
        }

        {
            let weak = Rc::downgrade(win);
            let expected_uri = index_uri.clone();
            webview.connect_load_changed(move |view, event| {
                if event != LoadEvent::Finished {
                    return;
                }
                let Some(win) = weak.upgrade() else {
                    return;
                };
                let uri = view
                    .uri()
                    .map(|value| value.to_string())
                    .unwrap_or_default();
                if uri != expected_uri {
                    return;
                }
                let pending = {
                    let mut state = win.borrow_mut();
                    let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                        return;
                    };
                    tab.ready = true;
                    tab.initialized = true;
                    tab.pending.take()
                };
                Window::send_init_tab(&win, id);
                match pending {
                    Some(PendingDoc::Path(path)) => Window::load_path(&win, id, &path),
                    Some(PendingDoc::CodePath(path)) => Window::load_path(&win, id, &path),
                    Some(PendingDoc::BinaryPath(path)) => Window::load_path(&win, id, &path),
                    Some(PendingDoc::DraftPath(path)) => Window::load_draft_path(&win, id, &path),
                    Some(PendingDoc::Empty(_)) => Window::load_empty(&win, id),
                    None => {}
                }
                if Window::active_id(&win) == Some(id) {
                    Window::focus_active(&win);
                }
            });
        }

        {
            let weak = Rc::downgrade(win);
            webview.connect_load_failed(move |_, _, failing_uri, error| {
                if failing_uri.starts_with("file://") {
                    if let Some(win) = weak.upgrade() {
                        Window::show_error(
                            &win,
                            crate::i18n::tr("The interface could not be loaded"),
                            &format!("{failing_uri}\n\n{}", error.message()),
                        );
                    }
                }
                true
            });
        }

        {
            let weak = Rc::downgrade(win);
            let expected_uri = index_uri.clone();
            webview.connect_decide_policy(move |_, decision, decision_type| {
                if decision_type != PolicyDecisionType::NavigationAction {
                    return false;
                }
                let Some(win) = weak.upgrade() else {
                    return false;
                };
                let Some(navigation) = decision.clone().downcast::<NavigationPolicyDecision>().ok()
                else {
                    return false;
                };
                let uri = navigation
                    .navigation_action()
                    .and_then(|action| action.request())
                    .and_then(|request| request.uri())
                    .map(|uri| uri.to_string())
                    .unwrap_or_default();
                let base = uri.split('#').next().unwrap_or("").to_string();

                // The script-enabled HTML preview is an iframe srcdoc.
                if uri == "about:srcdoc" || uri == "about:blank" {
                    return false;
                }

                if uri == expected_uri {
                    let initialized = win
                        .borrow()
                        .tabs
                        .iter()
                        .find(|tab| tab.id == id)
                        .map(|tab| tab.initialized)
                        .unwrap_or(false);
                    if initialized {
                        decision.ignore();
                        return true;
                    }
                    return false;
                }
                if uri.starts_with(&format!("{expected_uri}#")) {
                    return false;
                }

                decision.ignore();
                if base.starts_with("file://") {
                    if let Some(path) = files::uri_to_path(&base) {
                        if files::is_supported(&path) {
                            Window::open_path(&win, path);
                        } else {
                            Window::open_external(&win, &uri);
                        }
                    }
                } else if is_external_scheme(&base) {
                    Window::open_external(&win, &uri);
                }
                true
            });
        }

        {
            let weak = Rc::downgrade(win);
            webview.connect_create(move |_, action| {
                let win = weak.upgrade()?;
                let uri = action
                    .request()
                    .and_then(|request| request.uri())
                    .map(|uri| uri.to_string())
                    .unwrap_or_default();
                if uri.starts_with("file://") {
                    if let Some(path) = files::uri_to_path(&uri) {
                        if files::is_supported(&path) {
                            Window::open_path(&win, path);
                        } else {
                            Window::open_external(&win, &uri);
                        }
                    }
                } else if is_external_scheme(&uri) {
                    Window::open_external(&win, &uri);
                }
                None
            });
        }

        webview.connect_context_menu(|_, menu, _, _| {
            for item in menu.items() {
                let blocked = matches!(
                    item.stock_action(),
                    ContextMenuAction::Reload
                        | ContextMenuAction::Stop
                        | ContextMenuAction::GoBack
                        | ContextMenuAction::GoForward
                        | ContextMenuAction::OpenLinkInNewWindow
                        | ContextMenuAction::OpenFrameInNewWindow
                        | ContextMenuAction::OpenImageInNewWindow
                );
                if blocked {
                    menu.remove(&item);
                }
            }
            false
        });

        webview.drag_dest_add_uri_targets();
        {
            let weak = Rc::downgrade(win);
            webview.connect_drag_data_received(move |widget, context, _, _, data, _, time| {
                let mut paths = Vec::new();
                for uri in data.uris() {
                    if let Some(path) = files::uri_to_path(&uri) {
                        paths.push(path);
                    }
                }
                if paths.is_empty() {
                    return;
                }
                context.drag_finish(true, false, time);
                let Some(win) = weak.upgrade() else {
                    return;
                };
                let Some(path) = paths.into_iter().next() else {
                    return;
                };
                glib::idle_add_local_once(move || {
                    if path.is_dir() {
                        Window::add_folder_root(&win, path);
                    } else {
                        Window::open_project_file_mode(&win, path, false);
                    }
                });
                glib::signal::signal_stop_emission_by_name(widget, "drag-data-received");
            });
        }
    }

    fn update_tab_bar(win: &SharedWindow) {
        let notebook = win.borrow().notebook.clone();
        // Tabs live in the shared web header; the GTK notebook strip stays hidden.
        notebook.set_show_tabs(false);
        notebook.set_show_border(false);
        Window::sync_shell_ui(win);
    }

    fn update_tab_label(win: &SharedWindow, id: u64) {
        let (label, title_label, pin_icon, close_button, name, tooltip, dirty, pinned) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            let tooltip = match &tab.path {
                Some(path) => path.to_string_lossy().into_owned(),
                None if tab.has_doc => match tab.untitled_kind {
                    "csv" => "Unsaved CSV document",
                    "todo" => "Unsaved todo.txt document",
                    "dot" => "Unsaved Graphviz DOT document",
                    "html" => "Unsaved HTML document",
                    "text" => "Unsaved plain text document",
                    _ => "Unsaved Markdown document",
                }
                .to_string(),
                None => "Welcome screen".to_string(),
            };
            (
                tab.label.clone(),
                tab.title_label.clone(),
                tab.pin_icon.clone(),
                tab.close_button.clone(),
                Window::tab_name(tab),
                tooltip,
                tab.dirty,
                tab.pinned,
            )
        };
        title_label.set_max_width_chars(if pinned { 24 } else { 32 });
        title_label.set_width_chars(if pinned { 14 } else { 16 });
        title_label.set_text(&if dirty { format!("• {name}") } else { name });
        pin_icon.set_visible(pinned);
        close_button.set_visible(!pinned);
        label.set_tooltip_text(Some(&tooltip));
        Window::sync_shell_ui(win);
    }

    fn sync_notebook_order(win: &SharedWindow) {
        let (notebook, webviews) = {
            let state = win.borrow();
            (
                state.notebook.clone(),
                state
                    .tabs
                    .iter()
                    .map(|tab| tab.webview.clone())
                    .collect::<Vec<_>>(),
            )
        };
        win.borrow_mut().syncing_tabs = true;
        for (index, webview) in webviews.iter().enumerate() {
            notebook.reorder_child(webview, Some(index as u32));
        }
        win.borrow_mut().syncing_tabs = false;
    }

    fn show_tab_context_menu(win: &SharedWindow, id: u64, event: &gdk::EventButton) {
        let pinned = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| tab.pinned)
            .unwrap_or(false);
        let menu = gtk::Menu::new();
        let item = gtk::MenuItem::with_label(if pinned { "Unpin tab" } else { "Pin tab" });
        let weak = Rc::downgrade(win);
        item.connect_activate(move |_| {
            if let Some(win) = weak.upgrade() {
                Window::set_tab_pinned(&win, id, !pinned);
            }
        });
        menu.append(&item);
        menu.show_all();
        win.borrow_mut().tab_menu = Some(menu.clone());
        menu.popup_at_pointer(Some(event));
    }

    fn on_page_reordered(win: &SharedWindow, child: &gtk::Widget, page_num: usize) {
        if win.borrow().syncing_tabs {
            return;
        }
        let id = {
            let state = win.borrow();
            state
                .tabs
                .iter()
                .find(|tab| tab.webview.upcast_ref::<gtk::Widget>() == child)
                .map(|tab| tab.id)
        };
        let Some(id) = id else {
            return;
        };
        let (from, pinned, len, pinned_total) = {
            let state = win.borrow();
            let Some(index) = state.tabs.iter().position(|tab| tab.id == id) else {
                return;
            };
            (
                index,
                state.tabs[index].pinned,
                state.tabs.len(),
                state.tabs.iter().filter(|tab| tab.pinned).count(),
            )
        };
        if len <= 1 {
            return;
        }
        let (min, max) = if pinned {
            (0, pinned_total.saturating_sub(1))
        } else {
            (pinned_total, len - 1)
        };
        let target = page_num.clamp(min, max);
        if target != from {
            let mut state = win.borrow_mut();
            let tab = state.tabs.remove(from);
            state.tabs.insert(target, tab);
        }
        Window::sync_notebook_order(win);
        Window::save_session(win);
    }

    fn move_tab(win: &SharedWindow, id: u64, index: usize) {
        let (from, pinned, len, pinned_total) = {
            let state = win.borrow();
            let Some(from) = state.tabs.iter().position(|tab| tab.id == id) else {
                return;
            };
            (
                from,
                state.tabs[from].pinned,
                state.tabs.len(),
                state.tabs.iter().filter(|tab| tab.pinned).count(),
            )
        };
        if len <= 1 {
            return;
        }
        let (min, max) = if pinned {
            (0, pinned_total.saturating_sub(1))
        } else {
            (pinned_total, len - 1)
        };
        let target = index.clamp(min, max);
        if target == from {
            return;
        }
        {
            let mut state = win.borrow_mut();
            let tab = state.tabs.remove(from);
            state.tabs.insert(target, tab);
        }
        Window::sync_notebook_order(win);
        Window::save_session(win);
    }

    fn keep_tab(win: &SharedWindow, id: u64) {
        let changed = {
            let mut state = win.borrow_mut();
            match state.tabs.iter_mut().find(|tab| tab.id == id) {
                Some(tab) if tab.preview => {
                    tab.preview = false;
                    true
                }
                _ => false,
            }
        };
        if changed {
            Window::update_tab_label(win, id);
            Window::save_session(win);
        }
    }

    fn set_tab_pinned(win: &SharedWindow, id: u64, pinned: bool) {
        {
            let mut state = win.borrow_mut();
            let Some(index) = state.tabs.iter().position(|tab| tab.id == id) else {
                return;
            };
            if state.tabs[index].pinned == pinned {
                return;
            }
            state.tabs[index].pinned = pinned;
            if pinned {
                // A pinned document is no longer an ephemeral single-click
                // preview target.
                state.tabs[index].preview = false;
            }
            let pinned_total = state.tabs.iter().filter(|tab| tab.pinned).count();
            let target = if pinned {
                pinned_total.saturating_sub(1)
            } else {
                pinned_total
            };
            let tab = state.tabs.remove(index);
            state.tabs.insert(target, tab);
        }
        Window::sync_notebook_order(win);
        Window::update_tab_label(win, id);
        Window::save_session(win);
    }

    fn on_tab_activated(win: &SharedWindow) {
        let (mode, theme) = {
            let state = win.borrow();
            let active_index = state.notebook.current_page().map(|index| index as usize);
            let mode = active_index
                .and_then(|index| state.tabs.get(index))
                .map(|tab| tab.mode.clone())
                .unwrap_or_else(|| state.mode.clone());
            (mode, state.current_theme.clone())
        };
        win.borrow_mut().mode = mode.clone();
        Window::update_title(win);
        Window::update_chrome_state(win);
        Window::sync_mode_buttons(win, &mode);
        Window::sync_theme_button(win, &theme);
        Window::sync_shell_ui(win);
        Window::save_session(win);
        let weak = Rc::downgrade(win);
        glib::idle_add_local_once(move || {
            if let Some(win) = weak.upgrade() {
                Window::focus_active(&win);
            }
        });
    }

    fn focus_active(win: &SharedWindow) {
        let webview = Window::active_index(win)
            .and_then(|index| win.borrow().tabs.get(index).map(|tab| tab.webview.clone()));
        if let Some(webview) = webview {
            webview.grab_focus();
        }
    }

    fn close_tab_by_id(win: &SharedWindow, id: u64) {
        let (len, index, notebook, is_welcome) = {
            let state = win.borrow();
            let Some(index) = state.tabs.iter().position(|tab| tab.id == id) else {
                return;
            };
            let tab = &state.tabs[index];
            (
                state.tabs.len(),
                index,
                state.notebook.clone(),
                !tab.has_doc && tab.path.is_none() && tab.draft_path.is_none(),
            )
        };
        if win.borrow().saving
            || win.borrow().dialog.is_some()
            || win.borrow().prompting
            || win.borrow().closing
        {
            return;
        }
        if is_welcome && len <= 1 {
            win.borrow().window.close();
            return;
        }
        if !is_welcome && len <= 1 {
            // Closing the last document must leave the welcome screen behind,
            // not destroy the window.
            Window::add_tab(win, None, false, false);
        }

        notebook.set_current_page(Some(index as u32));
        let dirty = {
            let state = win.borrow();
            state.tabs.get(index).map(|tab| tab.dirty).unwrap_or(false)
        };
        if !dirty {
            Window::remove_tab(win, id);
            return;
        }

        let weak = Rc::downgrade(win);
        Window::confirm_replace_tab(
            win,
            id,
            "closing this tab",
            Box::new(move || {
                if let Some(win) = weak.upgrade() {
                    Window::remove_tab(&win, id);
                }
            }),
        );
    }

    fn remove_tab(win: &SharedWindow, id: u64) {
        let (len, index, notebook) = {
            let state = win.borrow();
            let Some(index) = state.tabs.iter().position(|tab| tab.id == id) else {
                return;
            };
            (state.tabs.len(), index, state.notebook.clone())
        };
        if len <= 1 {
            return;
        }
        {
            let state = win.borrow();
            if let Some(draft) = state.tabs.get(index).and_then(|tab| tab.draft_path.clone()) {
                if files::is_draft_path(&draft) {
                    let _ = std::fs::remove_file(&draft);
                }
            }
        }
        Window::unwatch_tab(win, id);
        notebook.remove_page(Some(index as u32));
        {
            let mut state = win.borrow_mut();
            if index < state.tabs.len() {
                state.tabs.remove(index);
            }
        }
        Window::update_tab_bar(win);
        Window::on_tab_activated(win);
    }

    // ------------------------------------------------------------------
    // Actions, header and menu
    // ------------------------------------------------------------------
    fn create_actions(win: &SharedWindow) {
        let specs: [(&'static str, ActionCallback); 14] = [
            ("new", Window::action_new),
            ("new-tab", Window::action_new_tab),
            ("new-window", Window::action_new_window),
            ("open", Window::action_open),
            ("open-folder", Window::action_open_folder),
            ("save", Window::action_save),
            ("save-as", Window::action_save_as),
            ("reload", Window::action_reload),
            ("export", Window::action_export),
            ("fullscreen", Window::action_fullscreen),
            ("shortcuts", Window::action_shortcuts),
            ("settings", Window::action_settings),
            ("about", Window::action_about),
            ("close", Window::action_close),
        ];
        for (name, callback) in specs {
            let action = gio::SimpleAction::new(name, None);
            let weak = Rc::downgrade(win);
            action.connect_activate(move |_, _| {
                if let Some(win) = weak.upgrade() {
                    callback(&win);
                }
            });
            win.borrow().window.add_action(&action);
            win.borrow_mut().actions.insert(name, action);
        }
    }

    fn build_menu(win: &SharedWindow) {
        let menu = gtk::Menu::new();
        let add_item = |label: &str, action: &str| {
            let item = gtk::MenuItem::with_label(label);
            item.set_action_name(Some(&format!("win.{action}")));
            menu.append(&item);
        };
        let add_separator = || {
            menu.append(&gtk::SeparatorMenuItem::new());
        };

        add_item(crate::i18n::tr("New File"), "new-tab");
        add_item(crate::i18n::tr("New Window"), "new-window");
        add_item(crate::i18n::tr("New Document…"), "new");
        add_item(crate::i18n::tr("Open…"), "open");
        add_item(crate::i18n::tr("Open Folder…"), "open-folder");
        add_item(crate::i18n::tr("Save"), "save");
        add_item(crate::i18n::tr("Save As…"), "save-as");
        add_separator();
        add_item(crate::i18n::tr("Reload from Disk"), "reload");
        add_item(crate::i18n::tr("Export as HTML…"), "export");
        add_separator();
        add_item(crate::i18n::tr("Fullscreen"), "fullscreen");
        add_item(crate::i18n::tr("Keyboard Shortcuts"), "shortcuts");
        add_item(crate::i18n::tr("Settings…"), "settings");
        add_separator();
        add_item(crate::i18n::tr("About ESP"), "about");
        menu.show_all();
        let window = win.borrow().window.clone();
        menu.set_attach_widget(Some(&window));

        win.borrow_mut().menu = Some(menu);
    }

    fn rebuild_menu(win: &SharedWindow) {
        win.borrow_mut().menu = None;
        Window::build_menu(win);
    }

    fn action_new(win: &SharedWindow) {
        Window::prompt_new_document(win);
    }
    fn action_new_tab(win: &SharedWindow) {
        Window::new_document(win, "markdown");
    }
    fn action_new_window(win: &SharedWindow) {
        Window::request_new_window(win);
    }
    fn action_open(win: &SharedWindow) {
        Window::ask_open(win);
    }
    fn action_open_folder(win: &SharedWindow) {
        Window::ask_open_folder(win);
    }
    fn action_save(win: &SharedWindow) {
        Window::request_save(win, false, None);
    }
    fn action_save_as(win: &SharedWindow) {
        Window::request_save(win, true, None);
    }
    fn action_reload(win: &SharedWindow) {
        if let Some(id) = Window::active_id(win) {
            Window::reload_tab(win, id, true);
        }
    }
    fn action_export(win: &SharedWindow) {
        if Window::active_has_doc(win) {
            Window::js_call_active(win, "sendExport", None);
        }
    }
    fn action_fullscreen(win: &SharedWindow) {
        let window = win.borrow().window.clone();
        let fullscreen = window
            .window()
            .map(|gdk_window| gdk_window.state().contains(gdk::WindowState::FULLSCREEN))
            .unwrap_or(false);
        if fullscreen {
            window.unfullscreen();
        } else {
            window.fullscreen();
        }
    }
    fn action_shortcuts(win: &SharedWindow) {
        Window::js_call_active(win, "showShortcuts", None);
    }
    fn action_settings(win: &SharedWindow) {
        Window::js_call_active(win, "showSettings", None);
    }
    fn action_about(win: &SharedWindow) {
        let (window, assets) = {
            let state = win.borrow();
            (state.window.clone(), state.assets.clone())
        };
        let dialog = gtk::AboutDialog::new();
        dialog.set_transient_for(Some(&window));
        dialog.set_modal(true);
        dialog.set_program_name(APP_NAME);
        dialog.set_version(Some(VERSION));
        dialog.set_comments(Some(crate::i18n::tr(
            "A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor with live Mermaid diagrams, LaTeX math, CSV tables and a split preview.",
        )));
        dialog.set_license_type(gtk::License::MitX11);
        dialog.set_authors(&["ESP contributors"]);
        match gdk_pixbuf::Pixbuf::from_file_at_scale(assets.join("icon.svg"), 96, 96, true) {
            Ok(logo) => dialog.set_logo(Some(&logo)),
            Err(_) => dialog.set_logo_icon_name(Some("accessories-text-editor")),
        }
        dialog.set_destroy_with_parent(true);
        dialog.run();
        dialog.close();
        Window::focus_active(win);
    }
    fn action_close(win: &SharedWindow) {
        win.borrow().window.close();
    }

    fn handle_window_action(win: &SharedWindow, id: u64, payload: &Value) {
        let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
        let window = win.borrow().window.clone();
        match action {
            "minimize" => window.iconify(),
            "toggle-maximize" => {
                if window.is_maximized() {
                    window.unmaximize();
                } else {
                    window.maximize();
                }
            }
            "close" => Window::action_close(win),
            "menu" => {
                let menu = win.borrow().menu.clone();
                let webview = {
                    let state = win.borrow();
                    state
                        .tabs
                        .iter()
                        .find(|tab| tab.id == id)
                        .map(|tab| tab.webview.clone())
                        .or_else(|| {
                            state
                                .notebook
                                .current_page()
                                .and_then(|index| state.tabs.get(index as usize))
                                .map(|tab| tab.webview.clone())
                        })
                };
                if let Some(menu) = menu {
                    let x = payload.get("x").and_then(Value::as_f64).unwrap_or(-1.0) as i32;
                    let y = payload.get("y").and_then(Value::as_f64).unwrap_or(-1.0) as i32;
                    let mut shown = false;
                    if let (Some(view), Some(gdk_window), true) = (
                        webview.as_ref(),
                        window.window(),
                        x >= 0 && y >= 0,
                    ) {
                        if let Some((wx, wy)) = view.translate_coordinates(&window, x, y) {
                            let rect = gdk::Rectangle::new(wx.max(0), wy.max(0), 1, 1);
                            menu.popup_at_rect(
                                &gdk_window,
                                &rect,
                                gdk::Gravity::NorthWest,
                                gdk::Gravity::NorthWest,
                                None,
                            );
                            shown = true;
                        }
                    }
                    if !shown {
                        menu.popup_at_pointer(None);
                    }
                }
            }
            "drag" => {
                let x = payload.get("screenX").and_then(Value::as_f64).unwrap_or(0.0) as i32;
                let y = payload.get("screenY").and_then(Value::as_f64).unwrap_or(0.0) as i32;
                let time = x11_server_time(&window).unwrap_or(0);
                window.begin_move_drag(1, x, y, time);
            }
            "resize-left" | "resize-right" | "resize-bottom" | "resize-bottom-left"
            | "resize-bottom-right" => {
                let edge = match action {
                    "resize-left" => gdk::WindowEdge::West,
                    "resize-right" => gdk::WindowEdge::East,
                    "resize-bottom" => gdk::WindowEdge::South,
                    "resize-bottom-left" => gdk::WindowEdge::SouthWest,
                    _ => gdk::WindowEdge::SouthEast,
                };
                let x = payload.get("screenX").and_then(Value::as_f64).unwrap_or(0.0) as i32;
                let y = payload.get("screenY").and_then(Value::as_f64).unwrap_or(0.0) as i32;
                let time = x11_server_time(&window).unwrap_or(0);
                window.begin_resize_drag(edge, 1, x, y, time);
            }
            _ => {}
        }
    }

    fn handle_chrome_command(win: &SharedWindow, command: i64) {
        match command {
            1 => Window::action_new(win),
            2 => Window::action_open(win),
            3 => Window::action_save(win),
            4 => Window::action_save_as(win),
            5 => Window::action_reload(win),
            6 => Window::action_export(win),
            7 => Window::action_fullscreen(win),
            8 => Window::action_shortcuts(win),
            9 => Window::action_about(win),
            10 => {
                if let Some(id) = Window::active_id(win) {
                    Window::close_tab_by_id(win, id);
                } else {
                    Window::action_close(win);
                }
            }
            12 => Window::apply_view_mode(win, "edit"),
            13 => Window::apply_view_mode(win, "split"),
            14 => Window::apply_view_mode(win, "preview"),
            15 => {
                if let Some(id) = Window::active_id(win) {
                    Window::js_call_tab(win, id, "toggleTheme", None);
                }
            }
            16 => {
                let zoom = win.borrow().zoom + 0.1;
                Window::apply_zoom(win, zoom, None);
            }
            17 => {
                let zoom = win.borrow().zoom - 0.1;
                Window::apply_zoom(win, zoom, None);
            }
            18 => Window::apply_zoom(win, 1.0, None),
            19 => {
                if let Some(id) = Window::active_id(win) {
                    Window::js_call_tab(win, id, "undo", None);
                }
            }
            20 => {
                if let Some(id) = Window::active_id(win) {
                    Window::js_call_tab(win, id, "redo", None);
                }
            }
            21 => {
                if let Some(id) = Window::active_id(win) {
                    Window::js_call_tab(win, id, "selectAll", None);
                }
            }
            22 => {
                if let Some(id) = Window::active_id(win) {
                    Window::js_call_tab(win, id, "useSystemTheme", None);
                }
            }
            23 => Window::new_document(win, "markdown"),
            24 => Window::action_settings(win),
            25 => Window::action_open_folder(win),
            26 => Window::action_new_window(win),
            _ => {}
        }
    }

    fn toggle_maximize(win: &SharedWindow) {
        let window = win.borrow().window.clone();
        if window.is_maximized() {
            window.unmaximize();
        } else {
            window.maximize();
        }
    }

    fn update_max_button(win: &SharedWindow, state: gdk::WindowState) {
        let maximized = state.contains(gdk::WindowState::MAXIMIZED);
        let (icon, label) = if maximized {
            ("window-restore-symbolic", "Restore")
        } else {
            ("window-maximize-symbolic", "Maximize")
        };
        let button = win.borrow().max_button.clone();
        let image = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Button);
        button.set_image(Some(&image));
        button.set_tooltip_text(Some(label));
    }

    // ------------------------------------------------------------------
    // Chrome and themes
    // ------------------------------------------------------------------
    fn root_for_path<'a>(state: &'a Window, path: &Path) -> Option<&'a Path> {
        state
            .roots
            .iter()
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.as_os_str().len())
            .map(PathBuf::as_path)
    }

    fn root_name(root: &Path) -> String {
        root.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned())
    }

    fn update_title(win: &SharedWindow) {
        let state = win.borrow();
        let Some(index) = state.notebook.current_page().map(|index| index as usize) else {
            return;
        };
        let Some(tab) = state.tabs.get(index) else {
            return;
        };
        let root = tab
            .path
            .as_deref()
            .and_then(|path| Window::root_for_path(&state, path))
            .or_else(|| state.roots.first().map(PathBuf::as_path));
        let title = if tab.has_doc {
            let mark = if tab.dirty { "• " } else { "" };
            match root {
                Some(root) => format!(
                    "{mark}{} — {} — {APP_NAME}",
                    Window::tab_name(tab),
                    Window::root_name(root)
                ),
                None => format!("{mark}{} — {APP_NAME}", Window::tab_name(tab)),
            }
        } else {
            match root {
                Some(root) => format!("{} — {APP_NAME}", Window::root_name(root)),
                None => APP_NAME.to_string(),
            }
        };
        state.window.set_title(&title);
    }

    fn update_chrome_state(win: &SharedWindow) {
        let (has_doc, has_path, kind, path) = {
            let state = win.borrow();
            let Some(index) = state.notebook.current_page().map(|index| index as usize) else {
                return;
            };
            let Some(tab) = state.tabs.get(index) else {
                return;
            };
            (tab.has_doc, tab.path.is_some(), tab.kind, tab.path.clone())
        };
        let state = win.borrow();
        let read_only_binary = matches!(kind, "binary" | "pdf" | "epub" | "cbz");
        for name in ["save", "save-as"] {
            if let Some(action) = state.actions.get(name) {
                action.set_enabled(has_doc && !read_only_binary);
            }
        }
        if let Some(action) = state.actions.get("export") {
            action.set_enabled(
                has_doc && kind != "code" && kind != "text" && kind != "html" && !read_only_binary,
            );
        }
        if let Some(action) = state.actions.get("reload") {
            action.set_enabled(has_doc && has_path);
        }
        state
            .save_button
            .set_sensitive(has_doc && !read_only_binary);
        let image = path.as_deref().and_then(files::image_info).is_some();
        let show_modes = image || (kind != "code" && kind != "text" && !read_only_binary);
        state.mode_box.set_visible(show_modes);
        for button in state.mode_buttons.values() {
            button.set_visible(show_modes);
            button.set_sensitive(has_doc);
        }
        drop(state);
        Window::sync_shell_ui(win);
    }

    fn workspace_roots_payload(state: &Window) -> Vec<Value> {
        state
            .roots
            .iter()
            .map(|root| {
                json!({
                    "path": root.to_string_lossy(),
                    "name": Window::root_name(root),
                })
            })
            .collect()
    }

    fn workspace_files_payload(state: &Window, active_id: u64) -> Vec<Value> {
        state
            .tabs
            .iter()
            .filter(|tab| tab.has_doc || tab.path.is_some() || tab.draft_path.is_some())
            .map(|tab| {
                json!({
                    "id": tab.id,
                    "title": Window::tab_name(tab),
                    "dirty": tab.dirty,
                    "preview": tab.preview,
                    "path": tab.path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                    "draftPath": tab.draft_path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                    "tooltip": tab.path.as_ref().map(|path| path.to_string_lossy().into_owned()).unwrap_or_default(),
                    "active": tab.id == active_id,
                })
            })
            .collect()
    }

    fn sync_shell_ui(win: &SharedWindow) {
        let (mode, theme, has_doc, has_path, dirty, kind, image, maximized, active_id, ids, workspace) = {
            let state = win.borrow();
            let active_index = state.notebook.current_page().map(|index| index as usize);
            let current = active_index.and_then(|index| state.tabs.get(index));
            let active_id = current.map(|tab| tab.id).unwrap_or(0);
            let (has_doc, has_path, dirty, kind, image) = match current {
                Some(tab) => (
                    tab.has_doc,
                    tab.path.is_some(),
                    tab.dirty,
                    tab.kind,
                    tab.path
                        .as_deref()
                        .and_then(files::image_info)
                        .is_some(),
                ),
                None => (false, false, false, "markdown", false),
            };
            let active_path = current
                .and_then(|tab| tab.path.as_ref())
                .map(|path| path.to_string_lossy().into_owned());
            let workspace = json!({
                "roots": Window::workspace_roots_payload(&state),
                "files": Window::workspace_files_payload(&state, active_id),
                "active": active_id,
                "activePath": active_path,
            });
            let ids = state
                .tabs
                .iter()
                .map(|tab| (tab.id, tab.mode.clone()))
                .collect::<Vec<_>>();
            (
                state.mode.clone(),
                state.current_theme.clone(),
                has_doc,
                has_path,
                dirty,
                kind,
                image,
                state.window.is_maximized(),
                active_id,
                ids,
                workspace,
            )
        };
        let payload = json!({
            "tabs": Vec::<Value>::new(),
            "active": 0,
            "mode": mode,
            "theme": theme,
            "hasDoc": has_doc,
            "hasPath": has_path,
            "dirty": dirty,
            "kind": kind,
            "image": image,
            "inset": 32.0,
            "maximized": maximized,
        });
        let _ = active_id;
        for (id, tab_mode) in ids {
            let mut tab_payload = payload.clone();
            if let Some(object) = tab_payload.as_object_mut() {
                object.insert("mode".to_string(), json!(tab_mode));
            }
            Window::js_call_tab(win, id, "setUiState", Some(tab_payload));
            Window::js_call_tab(win, id, "setWorkspace", Some(workspace.clone()));
        }
        Window::js_call_tab(win, SIDEBAR_ID, "setWorkspace", Some(workspace));
        Window::js_call_tab(
            win,
            SIDEBAR_ID,
            "setSidebarState",
            Some(json!({
                "hasDoc": has_doc,
                "canSave": has_doc && kind != "binary",
            })),
        );
    }

    fn sync_mode_buttons(win: &SharedWindow, mode: &str) {
        let mode = match mode {
            "edit" | "split" | "preview" => mode,
            _ => "split",
        };
        let buttons = {
            let mut state = win.borrow_mut();
            state.syncing_modes = true;
            state.mode_buttons.clone()
        };
        for (name, button) in buttons {
            button.set_active(name == mode);
        }
        win.borrow_mut().syncing_modes = false;
    }

    fn sync_theme_button(win: &SharedWindow, theme: &str) {
        let (icon, tooltip) = if theme == "dark" {
            (
                "weather-clear-symbolic",
                "Switch to light theme (Ctrl+Shift+D)",
            )
        } else {
            (
                "weather-clear-night-symbolic",
                "Switch to dark theme (Ctrl+Shift+D)",
            )
        };
        let button = win.borrow().theme_button.clone();
        let image = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Button);
        button.set_image(Some(&image));
        button.set_tooltip_text(Some(tooltip));
    }

    fn apply_chrome_theme(win: &SharedWindow) {
        let (provider, theme) = {
            let state = win.borrow();
            (state.css_provider.clone(), state.current_theme.clone())
        };
        if let Err(error) = provider.load_from_data(theme::chrome_css(&theme).as_bytes()) {
            eprintln!("mdview: could not apply chrome style: {error}");
        }
    }

    fn apply_theme_to_window(win: &SharedWindow, theme: &str) {
        let dark = theme == "dark";
        if let Some(settings) = gtk::Settings::default() {
            settings.set_gtk_application_prefer_dark_theme(dark);
        }
        let (webviews, sidebar): (Vec<WebView>, WebView) = {
            let mut state = win.borrow_mut();
            state.current_theme = if dark { "dark" } else { "light" }.to_string();
            let views: Vec<WebView> =
                state.tabs.iter().map(|tab| tab.webview.clone()).collect();
            (views, state.sidebar.clone())
        };
        if let Ok(rgba) = gdk::RGBA::parse(background_color(theme)) {
            for webview in &webviews {
                webview.set_background_color(&rgba);
            }
        }
        if let Ok(rgba) = gdk::RGBA::parse(sidebar_background_color(theme)) {
            sidebar.set_background_color(&rgba);
        }
        Window::apply_chrome_theme(win);
    }

    fn active_tab_mode(win: &SharedWindow) -> String {
        let state = win.borrow();
        let active_index = state.notebook.current_page().map(|index| index as usize);
        active_index
            .and_then(|index| state.tabs.get(index))
            .map(|tab| tab.mode.clone())
            .unwrap_or_else(|| state.mode.clone())
    }

    fn set_tab_mode(win: &SharedWindow, id: u64, mode: &str) {
        let mode = match mode {
            "edit" | "split" | "preview" => mode,
            _ => "split",
        };
        let active = Window::active_id(win) == Some(id);
        let changed = {
            let mut state = win.borrow_mut();
            match state.tabs.iter_mut().find(|tab| tab.id == id) {
                Some(tab) if tab.mode != mode => {
                    tab.mode = mode.to_string();
                    if active {
                        state.mode = mode.to_string();
                    }
                    true
                }
                _ => false,
            }
        };
        if changed {
            Window::js_call_tab(win, id, "setViewMode", Some(json!({"mode": mode})));
            if active {
                Window::sync_mode_buttons(win, mode);
                Window::sync_shell_ui(win);
                Window::save_session(win);
            }
        }
    }

    fn apply_view_mode(win: &SharedWindow, mode: &str) {
        let mode = match mode {
            "edit" | "split" | "preview" => mode,
            _ => "split",
        };
        let active = Window::active_id(win);
        if let Some(id) = active {
            Window::set_tab_mode(win, id, mode);
        }
        win.borrow_mut().mode = mode.to_string();
        Window::sync_mode_buttons(win, mode);
        Window::sync_shell_ui(win);
    }

    fn update_ui_state(
        win: &SharedWindow,
        source: u64,
        mode: Option<&str>,
        theme: Option<&str>,
        has_doc: Option<bool>,
    ) {
        let active = Window::active_id(win);
        if active != Some(source) {
            return;
        }
        let ready = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == source)
            .map(|tab| tab.ready)
            .unwrap_or(false);
        if !ready {
            return;
        }

        if let Some(mode) = mode {
            if ["edit", "split", "preview"].contains(&mode) {
                let changed = {
                    let mut state = win.borrow_mut();
                    let changed = state.mode != mode
                        || state
                            .tabs
                            .iter()
                            .find(|tab| tab.id == source)
                            .map(|tab| tab.mode != mode)
                            .unwrap_or(false);
                    state.mode = mode.to_string();
                    if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == source) {
                        tab.mode = mode.to_string();
                    }
                    changed
                };
                Window::sync_mode_buttons(win, mode);
                if changed {
                    Window::save_session(win);
                }
            }
        }

        if let Some(theme) = theme {
            if theme == "light" || theme == "dark" {
                let changed = win.borrow().current_theme != theme;
                Window::sync_theme_button(win, theme);
                Window::apply_theme_to_window(win, theme);
                if changed {
                    let ids: Vec<u64> = win.borrow().tabs.iter().map(|tab| tab.id).collect();
                    for id in ids {
                        if id != source {
                            Window::js_call_tab(win, id, "setTheme", Some(json!({"theme": theme})));
                        }
                    }
                    Window::js_call_tab(
                        win,
                        SIDEBAR_ID,
                        "setTheme",
                        Some(json!({"theme": theme})),
                    );
                }
            }
        }

        if let Some(has_doc) = has_doc {
            if has_doc {
                let mut changed = false;
                {
                    let mut state = win.borrow_mut();
                    if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == source) {
                        if !tab.has_doc {
                            tab.has_doc = true;
                            changed = true;
                        }
                    }
                }
                if changed {
                    Window::update_chrome_state(win);
                }
            }
        }
        Window::sync_shell_ui(win);
    }

    fn apply_zoom(win: &SharedWindow, level: f64, source: Option<u64>) {
        let level = level.clamp(0.5, 3.0);
        let tabs: Vec<(u64, WebView)> = {
            let mut state = win.borrow_mut();
            state.zoom = level;
            state
                .tabs
                .iter()
                .map(|tab| (tab.id, tab.webview.clone()))
                .collect()
        };
        for (id, webview) in tabs {
            webview.set_zoom_level(level);
            if Some(id) != source {
                Window::js_call_tab(win, id, "setZoomState", Some(json!({"level": level})));
            }
        }
    }

    // ------------------------------------------------------------------
    // Document lifecycle
    // ------------------------------------------------------------------
    fn document_payload(
        tab: &Tab,
        text: &str,
        preserve: bool,
        project_root: Option<&Path>,
    ) -> Value {
        let kind = tab.kind;
        let (name, base) = match &tab.path {
            Some(path) => (
                path.file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "Untitled".to_string()),
                files::dir_uri(path),
            ),
            None => (
                files::default_untitled_name(kind).to_string(),
                files::cwd_uri(),
            ),
        };
        json!({
            "path": tab.path.as_ref().map(|path| path.to_string_lossy().into_owned()),
            "draftPath": tab.draft_path.as_ref().map(|path| path.to_string_lossy().into_owned()),
            "name": name,
            "baseHref": base,
            "content": text,
            "preserve": preserve,
            "kind": kind,
            "language": tab.language,
            "encoding": tab.encoding,
            "projectRoot": project_root.map(|path| path.to_string_lossy().into_owned()),
            "image": tab.path.as_deref().and_then(files::image_payload),
        })
    }

    fn send_document(win: &SharedWindow, id: u64, text: &str, preserve: bool) {
        let payload = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            let root = tab
                .path
                .as_deref()
                .and_then(|path| Window::root_for_path(&state, path))
                .map(Path::to_path_buf);
            Window::document_payload(tab, text, preserve, root.as_deref())
        };
        Window::js_call_tab(win, id, "loadDocument", Some(payload));
        Window::send_companion(win, id);
    }

    fn companion_payload(comp: &Companion) -> Value {
        let name = comp
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Second file".to_string());
        json!({
            "path": comp.path.to_string_lossy(),
            "name": name,
            "kind": comp.kind,
            "language": comp.language,
            "encoding": comp.encoding,
            "content": comp.text,
        })
    }

    fn send_companion(win: &SharedWindow, id: u64) {
        let payload = {
            let state = win.borrow();
            state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .and_then(|tab| tab.companion.as_ref())
                .map(Window::companion_payload)
        };
        match payload {
            Some(payload) => Window::js_call_tab(win, id, "companionLoaded", Some(payload)),
            None => Window::js_call_tab(win, id, "companionClosed", None),
        }
    }

    fn load_companion(win: &SharedWindow, id: u64, path: PathBuf) {
        let path = files::normalize_path(&path.to_string_lossy());
        {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            if tab.kind != "html" {
                return;
            }
        }
        if !path.is_file() {
            Window::toast_tab(
                win,
                id,
                &format!("File not found: {}", path.display()),
                "error",
            );
            return;
        }
        let (raw, encoding) = match files::read_text_with_encoding(&path) {
            Ok(value) => value,
            Err(error) => {
                Window::toast_tab(
                    win,
                    id,
                    &format!("Could not open the second file: {error}"),
                    "error",
                );
                return;
            }
        };
        let (text, eol) = files::normalize_newlines(&raw);
        let kind = files::companion_kind(&path);
        let language = files::language_for(&path);
        {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            tab.companion = Some(Companion {
                path,
                kind,
                language,
                encoding: encoding.to_string(),
                eol,
                text,
            });
        }
        Window::send_companion(win, id);
    }

    fn ask_open_companion(win: &SharedWindow) {
        let active = Window::active_id(win);
        let Some(id) = active else {
            return;
        };
        let (busy, window, start) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            if tab.kind != "html" {
                return;
            }
            let start = tab
                .companion
                .as_ref()
                .and_then(|companion| companion.path.parent())
                .or_else(|| tab.path.as_ref().and_then(|path| path.parent()))
                .map(Path::to_path_buf);
            (Window::busy_state(&state), state.window.clone(), start)
        };
        if busy {
            return;
        }
        let chooser = gtk::FileChooserNative::new(
            Some(crate::i18n::tr("Open Second File")),
            Some(&window),
            gtk::FileChooserAction::Open,
            Some(crate::i18n::tr("Open")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        if let Some(start) = start {
            chooser.set_current_folder(start);
        }
        win.borrow_mut().dialog = Some(chooser.clone().upcast());

        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            win.borrow_mut().dialog = None;
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            Window::focus_active(&win);
            if let Some(path) = path {
                Window::load_companion(&win, id, path);
            }
        });
        chooser.show();
    }

    fn save_companion(win: &SharedWindow, id: u64, payload: &Value) {
        let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
        let text = payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let info = {
            let state = win.borrow();
            state.tabs.iter().find(|tab| tab.id == id).and_then(|tab| {
                tab.companion.as_ref().map(|companion| {
                    (
                        companion.path.clone(),
                        companion.encoding.clone(),
                        companion.eol.clone(),
                    )
                })
            })
        };
        let Some((path, encoding, eol)) = info else {
            Window::js_call_tab(
                win,
                id,
                "companionSaved",
                Some(json!({
                    "request": request,
                    "ok": false,
                    "error": "No second file is open",
                })),
            );
            return;
        };
        let disk_text = if eol == "\n" {
            text.clone()
        } else {
            text.replace('\n', &eol)
        };
        match files::write_text_with_encoding(&path, &disk_text, &encoding) {
            Ok(()) => {
                {
                    let mut state = win.borrow_mut();
                    if let Some(companion) = state
                        .tabs
                        .iter_mut()
                        .find(|tab| tab.id == id)
                        .and_then(|tab| tab.companion.as_mut())
                    {
                        companion.text = text;
                    }
                }
                Window::js_call_tab(
                    win,
                    id,
                    "companionSaved",
                    Some(json!({
                        "request": request,
                        "ok": true,
                        "error": Value::Null,
                        "path": path.to_string_lossy(),
                    })),
                );
            }
            Err(error) => {
                let message = error.to_string();
                Window::js_call_tab(
                    win,
                    id,
                    "companionSaved",
                    Some(json!({
                        "request": request,
                        "ok": false,
                        "error": message,
                    })),
                );
                Window::toast_tab(
                    win,
                    id,
                    &format!("Could not save the second file: {error}"),
                    "error",
                );
            }
        }
    }

    fn close_companion(win: &SharedWindow, id: u64) {
        {
            let mut state = win.borrow_mut();
            if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) {
                tab.companion = None;
            }
        }
        Window::js_call_tab(win, id, "companionClosed", None);
    }

    /// Read a slice of a binary tab and push it to the web UI. `initial` uses
    /// `loadDocument` so the ordinary per-tab document setup runs; later
    /// requests update the existing hex view.
    fn send_binary(
        win: &SharedWindow,
        id: u64,
        request: u64,
        offset: u64,
        length: u64,
        initial: bool,
    ) {
        let project_root = {
            let state = win.borrow();
            state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .and_then(|tab| tab.path.as_deref())
                .and_then(|path| Window::root_for_path(&state, path))
                .map(|root| root.to_string_lossy().into_owned())
        };
        let (path, name, base, mut cache) = {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            let Some(path) = tab.path.clone() else {
                return;
            };
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "Binary".to_string());
            let base = files::dir_uri(&path);
            (path, name, base, tab.hex_cache.take())
        };

        let window_length = length.min(crate::hexview::window_bytes());
        let mut payload = match crate::hexview::read_window(
            &path,
            &mut cache,
            offset,
            window_length,
            crate::hexview::buffer_bytes(),
        ) {
            Ok(window) => {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.hex_cache = cache;
                    tab.hex_offset = window.offset;
                    tab.hex_length = window.data.len() as u64;
                }
                json!({
                    "ok": true,
                    "error": Value::Null,
                    "binary": {
                        "request": request,
                        "offset": window.offset,
                        "length": window.data.len(),
                        "fileSize": window.file_size,
                        "maxLength": crate::hexview::buffer_bytes(),
                        "clipped": false,
                        "hasMore": (window.offset + window.data.len() as u64) < window.file_size,
                        "data": base64::engine::general_purpose::STANDARD.encode(&window.data),
                        "cacheStart": window.cache_start,
                        "cacheLength": window.cache_length,
                    }
                })
            }
            Err(error) => {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.hex_cache = cache;
                }
                json!({
                    "ok": false,
                    "error": error.to_string(),
                    "binary": {
                        "request": request,
                        "offset": offset,
                        "length": 0,
                        "fileSize": 0,
                        "maxLength": crate::hexview::buffer_bytes(),
                        "clipped": false,
                        "hasMore": false,
                        "data": "",
                    }
                })
            }
        };
        let object = payload
            .as_object_mut()
            .expect("binary payload is an object");
        object.insert(
            "path".to_string(),
            json!(path.to_string_lossy().into_owned()),
        );
        object.insert("name".to_string(), json!(name));
        object.insert("baseHref".to_string(), json!(base));
        object.insert("content".to_string(), json!(""));
        object.insert("kind".to_string(), json!("binary"));
        object.insert("language".to_string(), json!("text"));
        object.insert("encoding".to_string(), json!("utf-8"));
        object.insert("projectRoot".to_string(), json!(project_root));
        object.insert(
            "image".to_string(),
            files::image_payload(&path).unwrap_or(Value::Null),
        );
        Window::js_call_tab(
            win,
            id,
            if initial { "loadDocument" } else { "hexData" },
            Some(payload),
        );
        if initial {
            Window::send_companion(win, id);
        }
    }

    fn apply_binary_edit(win: &SharedWindow, id: u64, request: u64, offset: u64, data: &[u8]) {
        let (path, mut cache, window_offset, window_length) = {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            let Some(path) = tab.path.clone() else {
                return;
            };
            let length = if tab.hex_length > 0 {
                tab.hex_length
            } else {
                crate::hexview::window_bytes()
            };
            (path, tab.hex_cache.take(), tab.hex_offset, length)
        };
        match crate::hexview::apply_edit(&mut cache, &path, offset, data) {
            Ok(()) => {
                let signature = files::file_signature(&path);
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.hex_cache = cache;
                    tab.external_seen = signature;
                    tab.hex_offset = window_offset;
                    tab.hex_length = window_length;
                }
                Window::send_binary(win, id, request, window_offset, window_length, false);
            }
            Err(error) => {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.hex_cache = cache;
                }
                Window::js_call_tab(
                    win,
                    id,
                    "binaryEditError",
                    Some(json!({
                        "request": request,
                        "error": error.to_string(),
                    })),
                );
            }
        }
    }

    /// Bring the main window to the foreground. On X11 (including a caller
    /// forcing XWayland) GTK's plain `present()` can be rejected by
    /// focus-stealing prevention when no event timestamp is available, leaving
    /// a freshly launched or re-activated window behind other applications.
    /// Asking the X server for a current timestamp gives the window manager a
    /// valid activation request instead.
    pub fn present_window(win: &SharedWindow) {
        let window = win.borrow().window.clone();
        window.deiconify();
        let timestamp = x11_server_time(&window).unwrap_or(0);
        window.present_with_time(timestamp);
    }

    pub fn add_folder_root(win: &SharedWindow, path: PathBuf) {
        let normalized = files::normalize_path(&path.to_string_lossy());
        if !normalized.is_dir() {
            Window::toast(
                win,
                &format!("Folder not found: {}", normalized.display()),
                "error",
            );
            return;
        }
        if win.borrow().roots.iter().any(|root| root == &normalized) {
            Window::sync_shell_ui(win);
            return;
        }
        win.borrow_mut().roots.push(normalized);
        Window::sync_shell_ui(win);
        Window::save_session(win);
    }

    fn remove_folder_root(win: &SharedWindow, path: &str) {
        let normalized = files::normalize_path(path);
        win.borrow_mut().roots.retain(|root| root != &normalized);
        Window::sync_shell_ui(win);
        Window::save_session(win);
    }

    pub fn open_path(win: &SharedWindow, path: PathBuf) {
        if path.is_dir() {
            Window::add_folder_root(win, path);
            return;
        }
        Window::open_path_mode(win, path, false);
    }

    /// Open action / Ctrl+O: with a single open file, replace that file in
    /// place instead of creating a second tab. Multiple tabs keep the normal
    /// new-tab behaviour.
    pub fn open_path_replacing_single(win: &SharedWindow, path: PathBuf) {
        if path.is_dir() {
            Window::add_folder_root(win, path);
            return;
        }
        Window::open_path_mode(win, path, true);
    }

    fn open_path_mode(win: &SharedWindow, path: PathBuf, reuse_single: bool) {
        let path = files::normalize_path(&path.to_string_lossy());
        if path.is_dir() {
            Window::add_folder_root(win, path);
            return;
        }
        if !path.is_file() {
            Window::toast(win, &format!("File not found: {}", path.display()), "error");
            return;
        }
        let rich = files::is_todoish(&path)
            || files::is_dotish(&path)
            || files::is_csvish(&path)
            || files::is_markdownish(&path)
            || files::is_htmlish(&path)
            || files::is_document_viewer(&path);
        let kind = if rich {
            files::OpenKind::Auto
        } else if files::is_probably_text_file(&path) {
            files::OpenKind::Code
        } else {
            files::OpenKind::Binary
        };
        Window::open_document(win, path, kind, reuse_single);
    }

    /// Open a file from the project tree. Markdown, CSV, todo.txt and DOT keep
    /// their rich views; every other readable text file opens in the plain code
    /// view, including `.txt`. Real (non-preview) open.
    pub fn open_project_path(win: &SharedWindow, path: PathBuf) {
        Window::open_project_file_mode(win, path, false);
    }

    pub fn open_project_path_replacing_single(win: &SharedWindow, path: PathBuf) {
        Window::open_project_file_mode_with(win, path, false, true);
    }

    /// Open a project file as either the reused "preview" tab (`preview`) or a
    /// persistent tab. Single-clicks use the preview tab; double-clicks open a
    /// real tab that stays open.
    pub fn open_project_file_mode(win: &SharedWindow, path: PathBuf, preview: bool) {
        Window::open_project_file_mode_with(win, path, preview, false);
    }

    fn open_project_file_mode_with(
        win: &SharedWindow,
        path: PathBuf,
        preview: bool,
        reuse_single: bool,
    ) {
        let path = files::normalize_path(&path.to_string_lossy());
        if path.is_dir() {
            Window::add_folder_root(win, path);
            return;
        }
        if !path.is_file() {
            Window::toast(win, &format!("File not found: {}", path.display()), "error");
            return;
        }
        let rich = files::is_todoish(&path)
            || files::is_dotish(&path)
            || files::is_csvish(&path)
            || files::is_markdownish(&path)
            || files::is_htmlish(&path)
            || files::is_document_viewer(&path);
        let kind = if rich {
            files::OpenKind::Auto
        } else if files::is_probably_text_file(&path) {
            files::OpenKind::Code
        } else {
            files::OpenKind::Binary
        };
        Window::open_project_file(win, path, kind, preview, reuse_single);
    }

    fn open_project_file(
        win: &SharedWindow,
        path: PathBuf,
        kind: files::OpenKind,
        preview: bool,
        reuse_single: bool,
    ) {
        if Window::busy_state(&win.borrow()) {
            return;
        }

        let existing = {
            let state = win.borrow();
            state
                .tabs
                .iter()
                .position(|tab| tab.path.as_deref() == Some(path.as_path()))
        };
        if let Some(index) = existing {
            let notebook = win.borrow().notebook.clone();
            notebook.set_current_page(Some(index as u32));
            if !preview {
                if let Some(tab) = win.borrow_mut().tabs.get_mut(index) {
                    tab.preview = false;
                }
            }
            Window::on_tab_activated(win);
            return;
        }

        let single = if reuse_single {
            let state = win.borrow();
            if state.tabs.len() == 1 && !state.tabs.first().map(|tab| tab.pinned).unwrap_or(false) {
                state.tabs.first().map(|tab| tab.id)
            } else {
                None
            }
        } else {
            None
        };
        if let Some(id) = single {
            if !preview {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.preview = false;
                }
            }
            Window::assign_document_or_prompt(win, id, path, kind);
            return;
        }

        let pending = match kind {
            files::OpenKind::Auto => PendingDoc::Path(path.clone()),
            files::OpenKind::Code => PendingDoc::CodePath(path.clone()),
            files::OpenKind::Binary => PendingDoc::BinaryPath(path.clone()),
        };

        if preview {
            // Reuse the current preview tab, replacing its document in place.
            let preview_tab = win
                .borrow()
                .tabs
                .iter()
                .find(|tab| tab.preview)
                .map(|tab| tab.id);
            if let Some(id) = preview_tab {
                let inherited_mode = Window::active_tab_mode(win);
                Window::set_tab_mode(win, id, &inherited_mode);
                let index = win
                    .borrow()
                    .tabs
                    .iter()
                    .position(|tab| tab.id == id)
                    .unwrap_or(0);
                let notebook = win.borrow().notebook.clone();
                notebook.set_current_page(Some(index as u32));
                Window::assign_document_or_prompt(win, id, path, kind);
                return;
            }

            // Otherwise reuse a welcome tab as the preview tab.
            let welcome_tab = win
                .borrow()
                .tabs
                .iter()
                .find(|tab| !tab.has_doc && tab.path.is_none() && !tab.pinned)
                .map(|tab| tab.id);
            if let Some(id) = welcome_tab {
                let inherited_mode = Window::active_tab_mode(win);
                Window::set_tab_mode(win, id, &inherited_mode);
                let index = win
                    .borrow()
                    .tabs
                    .iter()
                    .position(|tab| tab.id == id)
                    .unwrap_or(0);
                let notebook = win.borrow().notebook.clone();
                notebook.set_current_page(Some(index as u32));
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.preview = true;
                }
                Window::assign_path_kind(win, id, path, kind);
                return;
            }

            // Otherwise create a new preview tab.
            Window::add_tab(win, Some(pending), true, true);
        } else {
            Window::add_tab(win, Some(pending), true, false);
        }
    }

    fn assign_document_or_prompt(
        win: &SharedWindow,
        id: u64,
        path: PathBuf,
        kind: files::OpenKind,
    ) {
        let dirty = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| tab.dirty)
            .unwrap_or(false);
        if !dirty {
            Window::assign_path_kind(win, id, path, kind);
            return;
        }
        let weak = Rc::downgrade(win);
        Window::confirm_replace_tab(
            win,
            id,
            "opening another file",
            Box::new(move || {
                if let Some(win) = weak.upgrade() {
                    Window::assign_path_kind(&win, id, path, kind);
                }
            }),
        );
    }

    fn open_document(win: &SharedWindow, path: PathBuf, kind: files::OpenKind, reuse_single: bool) {
        let path = files::normalize_path(&path.to_string_lossy());
        if !path.is_file() {
            Window::toast(win, &format!("File not found: {}", path.display()), "error");
            return;
        }
        if Window::busy_state(&win.borrow()) {
            return;
        }

        let existing = {
            let state = win.borrow();
            state
                .tabs
                .iter()
                .position(|tab| tab.path.as_deref() == Some(path.as_path()))
        };
        if let Some(index) = existing {
            let notebook = win.borrow().notebook.clone();
            notebook.set_current_page(Some(index as u32));
            Window::on_tab_activated(win);
            return;
        }

        let single = {
            let state = win.borrow();
            if state.tabs.len() == 1 {
                state
                    .tabs
                    .first()
                    .filter(|tab| !tab.pinned)
                    .map(|tab| (tab.id, !tab.has_doc && tab.path.is_none()))
            } else {
                None
            }
        };

        if let Some((id, empty)) = single {
            if empty {
                Window::assign_path_kind(win, id, path, kind);
                return;
            }
            if reuse_single {
                Window::assign_document_or_prompt(win, id, path, kind);
                return;
            }
        }

        let pending = match kind {
            files::OpenKind::Auto => PendingDoc::Path(path),
            files::OpenKind::Code => PendingDoc::CodePath(path),
            files::OpenKind::Binary => PendingDoc::BinaryPath(path),
        };
        Window::add_tab(win, Some(pending), true, false);
    }

    fn new_document(win: &SharedWindow, kind: &'static str) {
        if Window::busy_state(&win.borrow()) {
            return;
        }
        let welcome = {
            let state = win.borrow();
            if state.tabs.len() == 1 {
                let tab = &state.tabs[0];
                if !tab.has_doc && tab.path.is_none() && !tab.pinned {
                    Some(tab.id)
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(id) = welcome {
            Window::assign_empty(win, id, kind);
        } else {
            Window::add_tab(win, Some(PendingDoc::Empty(kind)), true, false);
        }
    }

    fn prompt_new_document(win: &SharedWindow) {
        if Window::busy_state(&win.borrow()) {
            return;
        }
        let ready = Window::active_index(win)
            .and_then(|index| win.borrow().tabs.get(index).map(|tab| tab.ready))
            .unwrap_or(false);
        if ready {
            Window::js_call_active(win, "newDocumentPrompt", None);
        } else {
            // The page cannot show the chooser yet; create the default kind.
            Window::new_document(win, "markdown");
        }
    }

    /// Change the type of an unsaved document from the status bar. Saved files
    /// keep the type implied by their extension.
    fn set_untitled_kind(win: &SharedWindow, id: u64, kind: &'static str) {
        let active = {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            if !tab.has_doc || tab.path.is_some() || tab.kind == kind {
                return;
            }
            tab.kind = kind;
            tab.untitled_kind = kind;
            tab.language = "text";
            state.notebook.current_page()
        };
        Window::update_tab_label(win, id);
        if active == Window::tab_index(win, id).map(|index| index as u32) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::save_session(win);
        Window::js_call_tab(
            win,
            id,
            "kindChanged",
            Some(json!({
                "kind": kind,
                "name": files::default_untitled_name(kind),
                "language": "text",
            })),
        );
    }

    fn assign_path_kind(win: &SharedWindow, id: u64, path: PathBuf, kind: files::OpenKind) {
        let (ready, active) = {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            if let Some(draft) = tab.draft_path.take() {
                if files::is_draft_path(&draft) {
                    let _ = std::fs::remove_file(&draft);
                }
            }
            tab.path = Some(path.clone());
            tab.has_doc = true;
            tab.dirty = false;
            tab.hex_cache = None;
            tab.companion = None;
            tab.kind = match kind {
                files::OpenKind::Auto => files::document_kind(Some(&path)),
                files::OpenKind::Code => "code",
                files::OpenKind::Binary => "binary",
            };
            tab.language = match kind {
                files::OpenKind::Binary => "text",
                _ => files::language_for(&path),
            };
            if !tab.ready {
                tab.pending = Some(match kind {
                    files::OpenKind::Auto => PendingDoc::Path(path.clone()),
                    files::OpenKind::Code => PendingDoc::CodePath(path.clone()),
                    files::OpenKind::Binary => PendingDoc::BinaryPath(path.clone()),
                });
            }
            (tab.ready, state.notebook.current_page())
        };
        Window::update_tab_label(win, id);
        if active == Window::tab_index(win, id).map(|index| index as u32) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        if ready {
            Window::load_path(win, id, &path);
        }
        Window::save_session(win);
    }

    fn assign_empty(win: &SharedWindow, id: u64, kind: &'static str) {
        let draft = files::create_draft(kind);
        let (ready, active) = {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            if let Some(old) = std::mem::replace(&mut tab.draft_path, draft) {
                if files::is_draft_path(&old) {
                    let _ = std::fs::remove_file(&old);
                }
            }
            tab.path = None;
            tab.untitled_kind = kind;
            tab.kind = kind;
            tab.language = "text";
            tab.has_doc = true;
            tab.dirty = false;
            tab.companion = None;
            if !tab.ready {
                tab.pending = Some(PendingDoc::Empty(kind));
            }
            (tab.ready, state.notebook.current_page())
        };
        Window::update_tab_label(win, id);
        if active == Window::tab_index(win, id).map(|index| index as u32) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        if ready {
            Window::load_empty(win, id);
        }
        Window::save_session(win);
    }

    fn read_normalized(path: &Path) -> std::io::Result<(String, String, bool)> {
        let (raw, replaced) = files::read_text(path)?;
        let (text, eol) = files::normalize_newlines(&raw);
        Ok((text, eol, replaced))
    }

    /// Read a document for its tab kind. Code files keep their detected
    /// encoding so a later save can reproduce it.
    fn read_document(path: &Path, kind: &str) -> std::io::Result<(String, String, bool, String)> {
        if kind == "code" || kind == "text" {
            let (raw, encoding) = files::read_text_with_encoding(path)?;
            let (text, eol) = files::normalize_newlines(&raw);
            Ok((text, eol, false, encoding.to_string()))
        } else {
            let (text, eol, replaced) = Window::read_normalized(path)?;
            Ok((text, eol, replaced, "utf-8".to_string()))
        }
    }

    fn load_path(win: &SharedWindow, id: u64, path: &Path) {
        let (kind, language) = {
            let state = win.borrow();
            match state.tabs.iter().find(|tab| tab.id == id) {
                Some(tab) => (tab.kind, tab.language),
                None => return,
            }
        };
        if kind == "binary" {
            {
                let mut state = win.borrow_mut();
                let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                    return;
                };
                tab.path = Some(path.to_path_buf());
                tab.eol = "\n".to_string();
                tab.saved_text.clear();
                tab.dirty = false;
                tab.has_doc = true;
                tab.pending = None;
                tab.kind = kind;
                tab.language = language;
                tab.encoding = "utf-8".to_string();
                tab.missing_notified = false;
                tab.external_seen = files::file_signature(path);
                tab.hex_cache = None;
                tab.companion = None;
                tab.hex_offset = 0;
                tab.hex_length = crate::hexview::window_bytes();
            }
            Window::update_tab_label(win, id);
            if Window::active_id(win) == Some(id) {
                Window::update_title(win);
                Window::update_chrome_state(win);
            }
            Window::watch_tab(win, id, Some(path));
            Window::send_binary(win, id, 0, 0, crate::hexview::window_bytes(), true);
            Window::add_recent(path);
            return;
        }
        if matches!(kind, "pdf" | "epub" | "cbz") {
            {
                let mut state = win.borrow_mut();
                let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                    return;
                };
                tab.path = Some(path.to_path_buf());
                tab.saved_text.clear();
                tab.dirty = false;
                tab.has_doc = true;
                tab.pending = None;
                tab.kind = kind;
                tab.language = language;
                tab.encoding = "utf-8".to_string();
                tab.eol = "\n".to_string();
                tab.missing_notified = false;
                tab.external_seen = files::file_signature(path);
                tab.hex_cache = None;
                tab.companion = None;
            }
            Window::update_tab_label(win, id);
            if Window::active_id(win) == Some(id) {
                Window::update_title(win);
                Window::update_chrome_state(win);
            }
            Window::watch_tab(win, id, Some(path));
            Window::send_document(win, id, "", false);
            Window::add_recent(path);
            return;
        }
        let (text, eol, replaced, encoding) = match Window::read_document(path, kind) {
            Ok(value) => value,
            Err(error) => {
                Window::toast_tab(win, id, &format!("Could not open file: {}", error), "error");
                Window::js_call_tab(win, id, "showWelcome", None);
                return;
            }
        };

        {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            tab.path = Some(path.to_path_buf());
            tab.eol = eol;
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.kind = kind;
            tab.language = language;
            tab.encoding = encoding;
            tab.missing_notified = false;
            tab.external_seen = None;
        }
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::watch_tab(win, id, Some(path));
        Window::send_document(win, id, &text, false);
        if kind != "code" {
            Window::add_recent(path);
        }
        if replaced {
            Window::toast_tab(
                win,
                id,
                "This file is not valid UTF-8; replacement characters were used",
                "error",
            );
        }
    }

    /// Reopen the active binary tab as plain text. This is deliberately
    /// one-way: the text view has no control to fall back to the hex view.
    fn open_binary_as_text(win: &SharedWindow, id: u64) {
        let path = {
            let state = win.borrow();
            match state.tabs.iter().find(|tab| tab.id == id) {
                Some(tab) if tab.kind == "binary" => tab.path.clone(),
                _ => None,
            }
        };
        let Some(path) = path else {
            return;
        };
        let (text, eol, encoding) = match Window::read_document(&path, "code") {
            Ok((text, eol, _replaced, encoding)) => (text, eol, encoding),
            Err(error) => {
                Window::toast_tab(win, id, &format!("Could not open file: {error}"), "error");
                return;
            }
        };
        {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            tab.kind = "code";
            tab.language = files::language_for(&path);
            tab.encoding = encoding;
            tab.eol = eol;
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.hex_cache = None;
            tab.companion = None;
            tab.external_seen = None;
        }
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::send_document(win, id, &text, false);
    }

    fn load_draft_path(win: &SharedWindow, id: u64, path: &Path) {
        // Draft files have no extension; the tab carries the kind restored
        // from the session.
        let kind = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| tab.untitled_kind)
            .unwrap_or_else(|| files::document_kind(Some(path)));
        let (text, eol, encoding) = match Window::read_document(path, kind) {
            Ok((text, eol, _replaced, encoding)) => (text, eol, encoding),
            Err(_) => {
                Window::load_empty(win, id);
                return;
            }
        };
        {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            tab.path = None;
            tab.draft_path = Some(path.to_path_buf());
            tab.untitled_kind = kind;
            tab.kind = kind;
            tab.language = "text";
            tab.encoding = encoding;
            tab.eol = eol;
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.missing_notified = false;
            tab.external_seen = None;
            tab.companion = None;
        }
        Window::unwatch_tab(win, id);
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::send_document(win, id, &text, false);
    }

    fn load_empty(win: &SharedWindow, id: u64) {
        {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            tab.path = None;
            tab.saved_text.clear();
            tab.eol = "\n".to_string();
            tab.encoding = "utf-8".to_string();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.missing_notified = false;
            tab.external_seen = None;
            tab.companion = None;
        }
        Window::unwatch_tab(win, id);
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::send_document(win, id, "", false);
    }

    // ------------------------------------------------------------------
    // Saving
    // ------------------------------------------------------------------
    fn request_save(win: &SharedWindow, save_as: bool, then: SaveThen) {
        let active = Window::active_id(win);
        if !save_as {
            let focused = active.map_or(false, |id| {
                let state = win.borrow();
                state
                    .tabs
                    .iter()
                    .find(|tab| tab.id == id)
                    .map(|tab| tab.companion_focused && tab.companion.is_some())
                    .unwrap_or(false)
            });
            if focused {
                Window::js_call_active(win, "saveCompanionNow", None);
                if let Some(then) = then {
                    then(true);
                }
                return;
            }
        }
        match active {
            Some(id) => Window::request_save_tab(win, id, save_as, then),
            None => {
                if let Some(then) = then {
                    then(false);
                }
            }
        }
    }

    fn request_save_tab(win: &SharedWindow, id: u64, save_as: bool, then: SaveThen) {
        Window::save_tab(win, id, save_as, false, then);
    }

    fn save_tab(win: &SharedWindow, id: u64, save_as: bool, autosave: bool, then: SaveThen) {
        let (ready, has_doc, kind, saving, dialog) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                if let Some(then) = then {
                    then(false);
                }
                return;
            };
            (
                tab.ready,
                tab.has_doc,
                tab.kind,
                state.saving,
                state.dialog.is_some(),
            )
        };
        if !ready || !has_doc || matches!(kind, "binary" | "pdf" | "epub" | "cbz") {
            if let Some(then) = then {
                then(false);
            }
            return;
        }
        if saving || dialog {
            return;
        }
        win.borrow_mut().saving = true;

        let weak = Rc::downgrade(win);
        Window::eval_js_tab(win, id, "window.mdtool.getContent(true)", move |raw| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            let Some(raw) = raw else {
                Window::finish_save(&win, false, then);
                Window::toast(&win, "Could not read the editor content", "error");
                return;
            };
            let parsed = serde_json::from_str::<Value>(&raw).ok().and_then(|value| {
                let text = value.get("text")?.as_str()?.to_string();
                let rev = value.get("rev").and_then(Value::as_i64).unwrap_or(0);
                Some((text, rev))
            });
            let Some((text, rev)) = parsed else {
                Window::finish_save(&win, false, then);
                Window::toast(&win, "Could not read the editor content", "error");
                return;
            };

            let (path, draft_path) = win
                .borrow()
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .map(|tab| (tab.path.clone(), tab.draft_path.clone()))
                .unwrap_or((None, None));
            if autosave {
                // Autosave never opens a save panel and never prompts; untitled
                // documents are backed up to their temporary draft file instead.
                if let Some(path) = path {
                    Window::write_and_finish(&win, id, &path, &text, rev, true, then);
                } else if let Some(draft) = draft_path {
                    Window::write_draft(&win, id, &draft, &text, rev, then);
                } else {
                    Window::finish_save(&win, false, then);
                }
            } else if save_as || path.is_none() {
                Window::ask_save_path(&win, id, text, rev, false, then);
            } else if let Some(path) = path {
                Window::write_and_finish(&win, id, &path, &text, rev, false, then);
            }
        });
    }

    fn autosave_tab(win: &SharedWindow, id: u64) {
        let (ready, has_doc, dirty, has_path, busy) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            (
                tab.ready,
                tab.has_doc,
                tab.dirty,
                tab.path.is_some() || tab.draft_path.is_some(),
                state.saving
                    || state.dialog.is_some()
                    // Never silently overwrite a file that changed on disk or
                    // was removed underneath us; leave those decisions to the
                    // user.
                    || tab.external_seen.is_some()
                    || tab.missing_notified,
            )
        };
        if !ready || !has_doc || !dirty || !has_path || busy {
            return;
        }
        Window::save_tab(win, id, false, true, None);
    }

    fn write_draft(win: &SharedWindow, id: u64, path: &Path, text: &str, rev: i64, then: SaveThen) {
        if let Err(error) = files::write_text(path, text) {
            Window::finish_save(win, false, then);
            Window::toast_tab(
                win,
                id,
                &format!("Could not save the temporary draft: {error}"),
                "error",
            );
            return;
        }
        let updated = {
            let mut state = win.borrow_mut();
            match state.tabs.iter_mut().find(|tab| tab.id == id) {
                Some(tab) => {
                    tab.saved_text = text.to_string();
                    tab.dirty = false;
                    tab.has_doc = true;
                    tab.draft_path = Some(path.to_path_buf());
                    true
                }
                None => false,
            }
        };
        if !updated {
            Window::finish_save(win, false, then);
            return;
        }
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        let (kind, language, encoding) = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| (tab.kind, tab.language, tab.encoding.clone()))
            .unwrap_or(("markdown", "text", "utf-8".to_string()));
        Window::js_call_tab(
            win,
            id,
            "markSaved",
            Some(json!({
                "rev": rev,
                "draft": true,
                "draftPath": path.to_string_lossy(),
                "kind": kind,
                "language": language,
                "encoding": encoding,
            })),
        );
        Window::finish_save(win, true, then);
    }

    fn ask_save_path(
        win: &SharedWindow,
        id: u64,
        text: String,
        rev: i64,
        autosave: bool,
        then: SaveThen,
    ) {
        let (window, current, untitled_kind) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                if let Some(then) = then {
                    then(false);
                }
                return;
            };
            (state.window.clone(), tab.path.clone(), tab.untitled_kind)
        };
        let chooser = gtk::FileChooserNative::new(
            Some(crate::i18n::tr("Save File")),
            Some(&window),
            gtk::FileChooserAction::Save,
            Some(crate::i18n::tr("Save")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        chooser.set_do_overwrite_confirmation(true);
        install_filters(&chooser);
        match &current {
            Some(path) => {
                if let Some(parent) = path.parent() {
                    chooser.set_current_folder(parent);
                }
                if let Some(name) = path.file_name() {
                    chooser.set_current_name(&name.to_string_lossy());
                }
            }
            None => {
                if let Ok(cwd) = std::env::current_dir() {
                    chooser.set_current_folder(cwd);
                }
                chooser.set_current_name(files::default_untitled_name(untitled_kind));
            }
        }
        win.borrow_mut().dialog = Some(chooser.clone().upcast());

        let then = std::cell::RefCell::new(then);
        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            win.borrow_mut().dialog = None;
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            Window::focus_active(&win);
            let Some(mut path) = path else {
                Window::finish_save(&win, false, then.take());
                return;
            };
            if path.extension().is_none() {
                let extension = win
                    .borrow()
                    .tabs
                    .iter()
                    .find(|tab| tab.id == id)
                    .and_then(|tab| tab.path.as_ref())
                    .and_then(|current| current.extension().map(|ext| ext.to_os_string()))
                    .unwrap_or_else(|| OsString::from(files::default_extension(untitled_kind)));
                if !extension.is_empty() {
                    path.set_extension(extension);
                }
            }
            Window::write_and_finish(&win, id, &path, &text, rev, autosave, then.take());
        });
        chooser.show();
    }

    fn write_and_finish(
        win: &SharedWindow,
        id: u64,
        path: &Path,
        text: &str,
        rev: i64,
        autosave: bool,
        then: SaveThen,
    ) {
        let (eol, encoding, kind) = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| (tab.eol.clone(), tab.encoding.clone(), tab.kind))
            .unwrap_or_else(|| ("\n".to_string(), "utf-8".to_string(), "markdown"));
        let disk_text = if eol == "\n" {
            text.to_string()
        } else {
            text.replace('\n', &eol)
        };
        let saved = if kind == "code" || kind == "text" {
            files::write_text_with_encoding(path, &disk_text, &encoding)
        } else {
            files::write_text(path, &disk_text)
        };
        if let Err(error) = saved {
            Window::finish_save(win, false, then);
            Window::show_error(
                win,
                crate::i18n::tr("Could not save the file"),
                &error.to_string(),
            );
            return;
        }

        let old_draft = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .and_then(|tab| tab.draft_path.clone());
        // The first save of a draft determines its type from the file name.
        let was_untitled = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| tab.path.is_none())
            .unwrap_or(false);
        let saved_kind = if was_untitled {
            files::document_kind(Some(path))
        } else {
            kind
        };
        let updated = {
            let mut state = win.borrow_mut();
            match state.tabs.iter_mut().find(|tab| tab.id == id) {
                Some(tab) => {
                    if let Some(draft) = old_draft.as_ref() {
                        if draft != path {
                            let _ = std::fs::remove_file(draft);
                        }
                        tab.draft_path = None;
                    }
                    tab.path = Some(path.to_path_buf());
                    tab.kind = saved_kind;
                    tab.untitled_kind = saved_kind;
                    tab.saved_text = text.to_string();
                    tab.dirty = false;
                    tab.has_doc = true;
                    tab.missing_notified = false;
                    tab.external_seen = None;
                    true
                }
                None => false,
            }
        };
        if !updated {
            Window::finish_save(win, false, then);
            return;
        }
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::watch_tab(win, id, Some(path));
        if !autosave {
            if kind != "code" {
                Window::add_recent(path);
            }
            Window::save_session(win);
        }

        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let (saved_kind, language, encoding, draft_path) = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| {
                (
                    tab.kind,
                    tab.language,
                    tab.encoding.clone(),
                    tab.draft_path.clone(),
                )
            })
            .unwrap_or(("markdown", "text", "utf-8".to_string(), None));
        Window::js_call_tab(
            win,
            id,
            "markSaved",
            Some(json!({
                "rev": rev,
                "path": path.to_string_lossy(),
                "draftPath": draft_path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                "name": name,
                "baseHref": files::dir_uri(path),
                "kind": saved_kind,
                "language": language,
                "encoding": encoding,
                "image": files::image_payload(path),
            })),
        );
        if !autosave {
            Window::toast_tab(win, id, &format!("Saved {name}"), "success");
        }
        Window::finish_save(win, true, then);
    }

    fn finish_save(win: &SharedWindow, ok: bool, then: SaveThen) {
        win.borrow_mut().saving = false;
        if let Some(then) = then {
            then(ok);
        }
    }

    // ------------------------------------------------------------------
    // Reload and external changes
    // ------------------------------------------------------------------
    fn reload_tab(win: &SharedWindow, id: u64, confirm: bool) {
        let (path, ready, dirty, busy) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            (
                tab.path.clone(),
                tab.ready,
                tab.dirty,
                Window::busy_state(&state),
            )
        };
        let Some(path) = path else {
            return;
        };
        if !ready || busy {
            return;
        }

        if confirm && dirty {
            let weak = Rc::downgrade(win);
            Window::confirm_replace_tab(
                win,
                id,
                "reloading from disk",
                Box::new(move || {
                    if let Some(win) = weak.upgrade() {
                        Window::reload_tab_now(&win, id, &path);
                    }
                }),
            );
        } else {
            Window::reload_tab_now(win, id, &path);
        }
    }

    fn reload_tab_now(win: &SharedWindow, id: u64, path: &Path) {
        let (kind, offset, length) = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| (tab.kind, tab.hex_offset, tab.hex_length))
            .unwrap_or(("markdown", 0, crate::hexview::window_bytes()));
        if kind == "binary" {
            if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                tab.external_seen = files::file_signature(path);
                tab.hex_cache = None;
            }
            Window::send_binary(win, id, 0, offset, length, true);
            Window::watch_tab(win, id, Some(path));
            Window::toast_tab(win, id, "Reloaded from disk", "");
            return;
        }
        if matches!(kind, "pdf" | "epub" | "cbz") {
            if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                tab.external_seen = files::file_signature(path);
            }
            Window::send_document(win, id, "", true);
            Window::watch_tab(win, id, Some(path));
            Window::toast_tab(win, id, "Reloaded from disk", "");
            return;
        }
        let (text, eol, replaced, encoding) = match Window::read_document(path, kind) {
            Ok(value) => value,
            Err(error) => {
                Window::toast_tab(
                    win,
                    id,
                    &format!("Could not reload file: {}", error),
                    "error",
                );
                return;
            }
        };
        {
            let mut state = win.borrow_mut();
            let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) else {
                return;
            };
            tab.eol = eol;
            tab.encoding = encoding;
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.missing_notified = false;
            tab.external_seen = None;
        }
        Window::update_tab_label(win, id);
        if Window::active_id(win) == Some(id) {
            Window::update_title(win);
            Window::update_chrome_state(win);
        }
        Window::send_document(win, id, &text, true);
        Window::watch_tab(win, id, Some(path));
        Window::toast_tab(win, id, "Reloaded from disk", "");
        if replaced {
            Window::toast_tab(
                win,
                id,
                "The file is not valid UTF-8; replacement characters were used",
                "error",
            );
        }
    }

    fn watch_tab(win: &SharedWindow, id: u64, path: Option<&Path>) {
        Window::unwatch_tab(win, id);
        let Some(path) = path else {
            return;
        };
        let file = gio::File::for_path(path);
        let Ok(monitor) = file.monitor_file(
            gio::FileMonitorFlags::WATCH_MOVES,
            None::<&gio::Cancellable>,
        ) else {
            return;
        };
        let weak = Rc::downgrade(win);
        monitor.connect_changed(move |_, _, _, _| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            let previous = {
                let mut state = win.borrow_mut();
                state
                    .tabs
                    .iter_mut()
                    .find(|tab| tab.id == id)
                    .and_then(|tab| tab.monitor_source.take())
            };
            if let Some(source) = previous {
                source.remove();
            }
            let weak = Rc::downgrade(&win);
            let source = glib::timeout_add_local(Duration::from_millis(350), move || {
                if let Some(win) = weak.upgrade() {
                    let mut state = win.borrow_mut();
                    if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) {
                        tab.monitor_source = None;
                    }
                    drop(state);
                    Window::check_disk(&win, id);
                }
                glib::ControlFlow::Break
            });
            let mut state = win.borrow_mut();
            match state.tabs.iter_mut().find(|tab| tab.id == id) {
                Some(tab) => tab.monitor_source = Some(source),
                None => source.remove(),
            }
        });
        let mut state = win.borrow_mut();
        if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == id) {
            tab.monitor = Some(monitor);
        }
    }

    fn unwatch_tab(win: &SharedWindow, id: u64) {
        let (source, monitor) = {
            let mut state = win.borrow_mut();
            match state.tabs.iter_mut().find(|tab| tab.id == id) {
                Some(tab) => (tab.monitor_source.take(), tab.monitor.take()),
                None => (None, None),
            }
        };
        if let Some(source) = source {
            source.remove();
        }
        if let Some(monitor) = monitor {
            monitor.cancel();
        }
    }

    fn check_disk(win: &SharedWindow, id: u64) {
        let (path, busy) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            (tab.path.clone(), state.saving || !tab.has_doc || !tab.ready)
        };
        let Some(path) = path else {
            return;
        };
        if busy {
            return;
        }

        if !path.exists() {
            let notify = {
                let mut state = win.borrow_mut();
                match state.tabs.iter_mut().find(|tab| tab.id == id) {
                    Some(tab) => {
                        if tab.missing_notified {
                            false
                        } else {
                            tab.missing_notified = true;
                            true
                        }
                    }
                    None => false,
                }
            };
            if notify {
                Window::toast_tab(win, id, "The file was removed from disk", "error");
            }
            return;
        }
        if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
            tab.missing_notified = false;
        }

        let kind = win
            .borrow()
            .tabs
            .iter()
            .find(|tab| tab.id == id)
            .map(|tab| tab.kind)
            .unwrap_or("markdown");
        if kind == "binary" {
            let signature = files::file_signature(&path);
            let (changed, offset, length) = {
                let state = win.borrow();
                let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                    return;
                };
                (
                    tab.external_seen != signature,
                    tab.hex_offset,
                    tab.hex_length,
                )
            };
            if changed {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.external_seen = signature;
                    tab.hex_cache = None;
                }
                Window::send_binary(win, id, 0, offset, length, true);
                Window::toast_tab(win, id, "Reloaded changes from disk", "");
            }
            Window::watch_tab(win, id, Some(&path));
            return;
        }
        if matches!(kind, "pdf" | "epub" | "cbz") {
            let signature = files::file_signature(&path);
            let changed = win
                .borrow()
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .map(|tab| tab.external_seen != signature)
                .unwrap_or(false);
            if changed {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.external_seen = signature;
                }
                Window::send_document(win, id, "", true);
                Window::toast_tab(win, id, "Reloaded changes from disk", "");
            }
            Window::watch_tab(win, id, Some(&path));
            return;
        }
        let (text, eol, _, encoding) = match Window::read_document(&path, kind) {
            Ok(value) => value,
            Err(_) => return,
        };
        let (dirty, saved) = {
            let state = win.borrow();
            let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                return;
            };
            (tab.dirty, tab.saved_text.clone())
        };
        if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
            tab.eol = eol;
            tab.encoding = encoding;
        }

        if text == saved {
            if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                tab.external_seen = None;
            }
            return;
        }

        if dirty {
            let changed = win
                .borrow()
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .and_then(|tab| tab.external_seen.as_deref())
                != Some(text.as_str());
            if changed {
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.external_seen = Some(text);
                }
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                Window::js_call_tab(win, id, "externalChange", Some(json!({"name": name})));
            }
            Window::watch_tab(win, id, Some(&path));
        } else {
            if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                tab.external_seen = None;
                tab.saved_text = text.clone();
            }
            Window::send_document(win, id, &text, true);
            Window::toast_tab(win, id, "Reloaded changes from disk", "");
            Window::watch_tab(win, id, Some(&path));
        }
    }

    // ------------------------------------------------------------------
    // Dialogs and closing
    // ------------------------------------------------------------------
    fn busy_state(state: &Window) -> bool {
        state.saving || state.dialog.is_some() || state.prompting || state.closing
    }

    fn ask_open(win: &SharedWindow) {
        let (busy, window, current) = {
            let state = win.borrow();
            let current = state
                .notebook
                .current_page()
                .and_then(|index| state.tabs.get(index as usize))
                .and_then(|tab| tab.path.clone());
            (Window::busy_state(&state), state.window.clone(), current)
        };
        if busy {
            return;
        }
        let chooser = gtk::FileChooserNative::new(
            Some(crate::i18n::tr("Open File")),
            Some(&window),
            gtk::FileChooserAction::Open,
            Some(crate::i18n::tr("Open")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        if let Some(path) = &current {
            if let Some(parent) = path.parent() {
                chooser.set_current_folder(parent);
            }
        }
        win.borrow_mut().dialog = Some(chooser.clone().upcast());

        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            win.borrow_mut().dialog = None;
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            Window::focus_active(&win);
            if let Some(path) = path {
                Window::open_path_replacing_single(&win, path);
            }
        });
        chooser.show();
    }

    fn ask_open_folder(win: &SharedWindow) {
        let (busy, window, start) = {
            let state = win.borrow();
            let start = state.roots.first().cloned().or_else(|| {
                state
                    .notebook
                    .current_page()
                    .and_then(|index| state.tabs.get(index as usize))
                    .and_then(|tab| tab.path.as_ref())
                    .and_then(|path| path.parent().map(|parent| parent.to_path_buf()))
            });
            (Window::busy_state(&state), state.window.clone(), start)
        };
        if busy {
            return;
        }
        let chooser = gtk::FileChooserNative::new(
            Some(crate::i18n::tr("Open Folder")),
            Some(&window),
            gtk::FileChooserAction::SelectFolder,
            Some(crate::i18n::tr("Open")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        if let Some(start) = start {
            chooser.set_current_folder(start);
        }
        win.borrow_mut().dialog = Some(chooser.clone().upcast());

        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            win.borrow_mut().dialog = None;
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            Window::focus_active(&win);
            if let Some(path) = path {
                Window::add_folder_root(&win, path);
            }
        });
        chooser.show();
    }

    fn request_new_window(win: &SharedWindow) {
        let (app, assets, debug, registry) = {
            let state = win.borrow();
            (
                state.window.application(),
                state.assets.clone(),
                state.debug,
                state.windows.clone(),
            )
        };
        let Some(app) = app else {
            return;
        };
        let Some(registry) = registry.upgrade() else {
            return;
        };
        glib::idle_add_local_once(move || {
            crate::open_new_window(&app, &registry, &assets, debug);
        });
    }

    fn request_quit_all(win: &SharedWindow) {
        APP_QUITTING.with(|flag| flag.set(true));
        let registry = win.borrow().windows.upgrade();
        if let Some(registry) = registry {
            let windows = registry.borrow().clone();
            for item in windows {
                item.borrow().window.close();
            }
        } else {
            win.borrow().window.close();
        }
    }

    fn confirm_replace_tab(
        win: &SharedWindow,
        id: u64,
        description: &str,
        on_proceed: Box<dyn FnOnce()>,
    ) {
        if win.borrow().prompting {
            return;
        }
        let (window, name) = {
            let state = win.borrow();
            let name = state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .map(Window::tab_name)
                .unwrap_or_else(|| "Untitled".to_string());
            (state.window.clone(), name)
        };
        win.borrow_mut().prompting = true;

        let description = crate::i18n::tr_owned(description);
        let dialog = gtk::MessageDialog::new(
            Some(&window),
            gtk::DialogFlags::empty(),
            gtk::MessageType::Question,
            gtk::ButtonsType::None,
            &crate::i18n::tr("Save changes to “{name}”?").replace("{name}", &name),
        );
        dialog.set_modal(true);
        dialog.set_secondary_text(Some(
            &crate::i18n::tr(
                "Your changes will be lost if you don’t save them before {description}.",
            )
            .replace("{description}", &description),
        ));
        dialog.add_button(crate::i18n::tr("Cancel"), gtk::ResponseType::Cancel);
        dialog.add_button(
            crate::i18n::tr("Discard Changes"),
            gtk::ResponseType::Reject,
        );
        dialog.add_button(crate::i18n::tr("Save"), gtk::ResponseType::Accept);
        dialog.set_default_response(gtk::ResponseType::Accept);

        let on_proceed = std::cell::RefCell::new(Some(on_proceed));
        let weak = Rc::downgrade(win);
        dialog.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            win.borrow_mut().prompting = false;
            dialog.close();
            Window::focus_active(&win);
            if response == gtk::ResponseType::Reject {
                if let Some(proceed) = on_proceed.take() {
                    proceed();
                }
            } else if response == gtk::ResponseType::Accept {
                let proceed = on_proceed.take();
                Window::request_save_tab(
                    &win,
                    id,
                    false,
                    Some(Box::new(move |ok| {
                        if ok {
                            if let Some(proceed) = proceed {
                                proceed();
                            }
                        }
                    })),
                );
            }
        });
        dialog.show();
    }

    fn on_delete(win: &SharedWindow) -> glib::Propagation {
        let (force, closing, busy) = {
            let state = win.borrow();
            (state.force_close, state.closing, Window::busy_state(&state))
        };
        if force {
            return glib::Propagation::Proceed;
        }
        if closing || busy {
            return glib::Propagation::Stop;
        }

        let (count, first_name, first_id, tab_count) = {
            let state = win.borrow();
            let dirty: Vec<&Tab> = state.tabs.iter().filter(|tab| tab.dirty).collect();
            (
                dirty.len(),
                dirty
                    .first()
                    .map(|tab| Window::tab_name(tab))
                    .unwrap_or_default(),
                dirty.first().map(|tab| tab.id),
                state.tabs.len(),
            )
        };
        if count == 0 {
            return glib::Propagation::Proceed;
        }

        let window = win.borrow().window.clone();
        win.borrow_mut().closing = true;

        let message = if tab_count == 1 {
            crate::i18n::tr("Save changes to “{name}” before closing?")
                .replace("{name}", &first_name)
        } else if count == 1 {
            crate::i18n::tr("Save changes to 1 document before closing?").to_string()
        } else {
            crate::i18n::tr("Save changes to {count} documents before closing?")
                .replace("{count}", &count.to_string())
        };
        let dialog = gtk::MessageDialog::new(
            Some(&window),
            gtk::DialogFlags::empty(),
            gtk::MessageType::Question,
            gtk::ButtonsType::None,
            &message,
        );
        dialog.set_modal(true);
        dialog.set_secondary_text(Some(crate::i18n::tr(
            "Your changes will be lost if you don’t save them.",
        )));
        dialog.add_button(crate::i18n::tr("Cancel"), gtk::ResponseType::Cancel);
        dialog.add_button(
            if count == 1 {
                crate::i18n::tr("Discard Changes")
            } else {
                crate::i18n::tr("Discard All")
            },
            gtk::ResponseType::Reject,
        );
        dialog.add_button(
            if count == 1 {
                crate::i18n::tr("Save")
            } else {
                crate::i18n::tr("Save All")
            },
            gtk::ResponseType::Accept,
        );
        dialog.set_default_response(gtk::ResponseType::Accept);

        let weak = Rc::downgrade(win);
        dialog.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            dialog.close();
            Window::focus_active(&win);
            if response == gtk::ResponseType::Reject {
                win.borrow_mut().force_close = true;
                win.borrow().window.close();
            } else if response == gtk::ResponseType::Accept {
                if tab_count == 1 {
                    if let Some(id) = first_id {
                        let weak = Rc::downgrade(&win);
                        Window::request_save_tab(
                            &win,
                            id,
                            false,
                            Some(Box::new(move |ok| {
                                if let Some(win) = weak.upgrade() {
                                    Window::close_after_save(&win, ok);
                                }
                            })),
                        );
                    }
                } else {
                    Window::save_all_dirty(&win);
                }
            } else {
                win.borrow_mut().closing = false;
                APP_QUITTING.with(|flag| flag.set(false));
            }
        });
        dialog.show();
        glib::Propagation::Stop
    }

    fn close_after_save(win: &SharedWindow, ok: bool) {
        if ok {
            win.borrow_mut().force_close = true;
            win.borrow().window.close();
        } else {
            win.borrow_mut().closing = false;
            APP_QUITTING.with(|flag| flag.set(false));
            Window::focus_active(win);
        }
    }

    fn save_all_dirty(win: &SharedWindow) {
        let next = {
            let state = win.borrow();
            state.tabs.iter().find(|tab| tab.dirty).map(|tab| tab.id)
        };
        match next {
            None => {
                win.borrow_mut().force_close = true;
                win.borrow().window.close();
            }
            Some(id) => {
                let weak = Rc::downgrade(win);
                Window::request_save_tab(
                    win,
                    id,
                    false,
                    Some(Box::new(move |ok| {
                        if let Some(win) = weak.upgrade() {
                            if ok {
                                Window::save_all_dirty(&win);
                            } else {
                                win.borrow_mut().closing = false;
                                APP_QUITTING.with(|flag| flag.set(false));
                                Window::focus_active(&win);
                            }
                        }
                    })),
                );
            }
        }
    }

    fn show_error(win: &SharedWindow, title: &str, detail: &str) {
        let window = win.borrow().window.clone();
        let dialog = gtk::MessageDialog::new(
            Some(&window),
            gtk::DialogFlags::empty(),
            gtk::MessageType::Error,
            gtk::ButtonsType::Close,
            title,
        );
        dialog.set_modal(true);
        dialog.set_secondary_text(Some(detail));
        dialog.run();
        dialog.close();
        Window::focus_active(win);
    }

    // ------------------------------------------------------------------
    // Export
    // ------------------------------------------------------------------
    fn handle_export_data(win: &SharedWindow, payload: &Value) {
        let (has_doc, busy, assets, current) = {
            let state = win.borrow();
            let current = state
                .notebook
                .current_page()
                .and_then(|index| state.tabs.get(index as usize))
                .and_then(|tab| tab.path.clone());
            (
                Window::active_has_doc(win),
                Window::busy_state(&state),
                state.assets.clone(),
                current,
            )
        };
        if !has_doc || busy {
            return;
        }

        let html = payload.get("html").and_then(Value::as_str).unwrap_or("");
        let title = payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Untitled");
        let has_math = payload
            .get("hasMath")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_code = payload
            .get("hasCode")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let theme = payload
            .get("theme")
            .and_then(Value::as_str)
            .unwrap_or("light");
        let source_path = payload
            .get("sourcePath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let document = build_export(html, title, has_math, has_code, theme, source_path, &assets);

        let window = win.borrow().window.clone();
        let chooser = gtk::FileChooserNative::new(
            Some(crate::i18n::tr("Export as HTML")),
            Some(&window),
            gtk::FileChooserAction::Save,
            Some(crate::i18n::tr("Export")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        chooser.set_do_overwrite_confirmation(true);
        let html_filter = gtk::FileFilter::new();
        html_filter.set_name(Some(crate::i18n::tr("HTML files")));
        html_filter.add_pattern("*.html");
        html_filter.add_pattern("*.htm");
        chooser.add_filter(html_filter);
        let all_filter = gtk::FileFilter::new();
        all_filter.set_name(Some(crate::i18n::tr("All files")));
        all_filter.add_pattern("*");
        chooser.add_filter(all_filter);

        match &current {
            Some(path) => {
                if let Some(parent) = path.parent() {
                    chooser.set_current_folder(parent);
                }
                let stem = path
                    .file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "Untitled".to_string());
                chooser.set_current_name(&format!("{stem}.html"));
            }
            None => {
                if let Ok(cwd) = std::env::current_dir() {
                    chooser.set_current_folder(cwd);
                }
                chooser.set_current_name("Untitled.html");
            }
        }
        win.borrow_mut().dialog = Some(chooser.clone().upcast());

        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            win.borrow_mut().dialog = None;
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            Window::focus_active(&win);
            let Some(mut path) = path else {
                return;
            };
            if path.extension().is_none() {
                path.set_extension("html");
            }
            if let Err(error) = files::write_text(&path, &document) {
                Window::show_error(
                    &win,
                    crate::i18n::tr("Could not export the file"),
                    &error.to_string(),
                );
                return;
            }
            Window::toast(
                &win,
                &format!(
                    "Exported {}",
                    path.file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default()
                ),
                "success",
            );
        });
        chooser.show();
    }

    // ------------------------------------------------------------------
    // Links and platform integration
    // ------------------------------------------------------------------
    fn open_external(win: &SharedWindow, uri: &str) {
        if !is_external_scheme(uri) && !uri.starts_with("file:") {
            return;
        }
        if let Err(error) =
            gio::AppInfo::launch_default_for_uri(uri, None::<&gio::AppLaunchContext>)
        {
            Window::toast(win, &format!("Could not open link: {error}"), "error");
        }
    }

    // ------------------------------------------------------------------
    // Bridge
    // ------------------------------------------------------------------
    fn footnote_reply(win: &SharedWindow, id: u64, request: u64, result: Result<Value, String>) {
        let payload = match result {
            Ok(mut value) => {
                if let Some(object) = value.as_object_mut() {
                    object.insert("request".to_string(), json!(request));
                    object.insert("ok".to_string(), json!(true));
                }
                value
            }
            Err(error) => json!({ "request": request, "ok": false, "error": error }),
        };
        Window::js_call_tab(win, id, "footnoteResult", Some(payload));
    }

    fn start_footnotes_import(win: &SharedWindow, id: u64, request: u64) {
        if Window::busy_state(&win.borrow()) {
            Window::footnote_reply(win, id, request, Err("The window is busy".to_string()));
            return;
        }
        let (parent, dir) = {
            let state = win.borrow();
            let dir = state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .and_then(|tab| tab.path.as_ref())
                .and_then(|path| path.parent())
                .map(|path| path.to_path_buf());
            (state.window.clone(), dir)
        };
        let chooser = gtk::FileChooserNative::new(
            Some(crate::i18n::tr("Import footnotes")),
            Some(&parent),
            gtk::FileChooserAction::Open,
            Some(crate::i18n::tr("Import")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        match dir {
            Some(dir) => {
                chooser.set_current_folder(dir);
            }
            None => {
                if let Ok(cwd) = std::env::current_dir() {
                    chooser.set_current_folder(cwd);
                }
            }
        }
        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            let result = match path {
                None => Ok(json!({ "cancelled": true })),
                Some(path) => crate::footnotes::read_export_bundle(&path),
            };
            Window::footnote_reply(&win, id, request, result);
        });
        chooser.show();
    }

    fn start_footnotes_export(win: &SharedWindow, id: u64, payload: &Value) {
        let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
        if Window::busy_state(&win.borrow()) {
            Window::footnote_reply(win, id, request, Err("The window is busy".to_string()));
            return;
        }
        let text = payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let files = payload.get("files").cloned().unwrap_or_else(|| json!([]));
        let manifest = payload
            .get("manifest")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let name = payload
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("Footnotes.zip")
            .to_string();
        let title = payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Export footnotes archive")
            .to_string();
        let (parent, dir) = {
            let state = win.borrow();
            let dir = state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .and_then(|tab| tab.path.as_ref())
                .and_then(|path| path.parent())
                .map(|path| path.to_path_buf())
                .or_else(|| std::env::current_dir().ok());
            (state.window.clone(), dir)
        };
        let title = crate::i18n::tr_owned(&title);
        let chooser = gtk::FileChooserNative::new(
            Some(&title),
            Some(&parent),
            gtk::FileChooserAction::Save,
            Some(crate::i18n::tr("Export")),
            Some(crate::i18n::tr("Cancel")),
        );
        chooser.set_modal(true);
        chooser.set_do_overwrite_confirmation(true);
        if let Some(dir) = dir {
            chooser.set_current_folder(dir);
        }
        chooser.set_current_name(&name);
        let weak = Rc::downgrade(win);
        chooser.connect_response(move |dialog, response| {
            let Some(win) = weak.upgrade() else {
                return;
            };
            let path = if response == gtk::ResponseType::Accept {
                dialog.filename()
            } else {
                None
            };
            dialog.destroy();
            let Some(mut path) = path else {
                Window::footnote_reply(&win, id, request, Ok(json!({ "cancelled": true })));
                return;
            };
            if path.extension().is_none() {
                path.set_extension("zip");
            }
            let result = crate::footnotes::write_export_archive(&path, &text, &manifest, &files)
                .map(|_| {
                    json!({
                        "path": path.to_string_lossy(),
                        "name": path
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                    })
                });
            Window::footnote_reply(&win, id, request, result);
        });
        chooser.show();
    }

    fn handle_footnotes_message(win: &SharedWindow, id: u64, kind: &str, payload: &Value) -> bool {
        let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
        match kind {
            "footnotes-load" => {
                let key = payload.get("key").and_then(Value::as_str).unwrap_or("");
                let result = if key.trim().is_empty() {
                    Err("Missing document key".to_string())
                } else {
                    Ok(json!({
                        "key": key,
                        "footnotes": crate::footnotes::load_document(key),
                    }))
                };
                Window::footnote_reply(win, id, request, result);
                true
            }
            "footnotes-fingerprint" => {
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                let result = Ok(crate::footnotes::document_fingerprint(path, text));
                Window::footnote_reply(win, id, request, result);
                true
            }
            "read-file-bytes" => {
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let result = if path.trim().is_empty() {
                    Err("Missing file path".to_string())
                } else {
                    files::read_base64_file(std::path::Path::new(path), files::MAX_VIEWER_BYTES)
                        .map(|(data, size)| json!({ "path": path, "size": size, "data": data }))
                };
                Window::footnote_reply(win, id, request, result);
                true
            }
            "read-text-file" => {
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let max_bytes = payload
                    .get("max")
                    .and_then(Value::as_u64)
                    .unwrap_or(512 * 1024)
                    .clamp(1024, 8 * 1024 * 1024);
                let result = if path.trim().is_empty() {
                    Err("Missing file path".to_string())
                } else {
                    files::read_text_file_limited(std::path::Path::new(path), max_bytes)
                        .map(|(text, size)| json!({ "path": path, "size": size, "text": text }))
                };
                Window::footnote_reply(win, id, request, result);
                true
            }
            "read-asset" => {
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let assets = win.borrow().assets.clone();
                let result = if path.trim().is_empty() {
                    Err("Missing asset path".to_string())
                } else {
                    files::read_asset_base64(&assets, path, files::MAX_ASSET_BYTES)
                        .map(|(data, size)| json!({ "path": path, "size": size, "data": data }))
                };
                Window::footnote_reply(win, id, request, result);
                true
            }
            "footnotes-save" => {
                let key = payload.get("key").and_then(Value::as_str).unwrap_or("");
                let name = payload.get("name").and_then(Value::as_str).unwrap_or("");
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let footnotes = payload
                    .get("footnotes")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                let result = crate::footnotes::save_document(key, name, path, &footnotes)
                    .map(|_| json!({ "key": key }));
                Window::footnote_reply(win, id, request, result);
                true
            }
            "footnotes-move" => {
                let from = payload.get("from").and_then(Value::as_str).unwrap_or("");
                let to = payload.get("to").and_then(Value::as_str).unwrap_or("");
                let result = crate::footnotes::move_document(from, to)
                    .map(|_| json!({ "from": from, "to": to }));
                Window::footnote_reply(win, id, request, result);
                true
            }
            "footnote-audio-save" => {
                let audio_id = payload.get("id").and_then(Value::as_str).unwrap_or("");
                let mime = payload.get("mime").and_then(Value::as_str).unwrap_or("");
                let data = payload.get("data").and_then(Value::as_str).unwrap_or("");
                let result = crate::footnotes::save_audio(audio_id, mime, data);
                Window::footnote_reply(win, id, request, result);
                true
            }
            "footnote-audio-load" => {
                let file = payload.get("file").and_then(Value::as_str).unwrap_or("");
                let result = crate::footnotes::load_audio(file);
                Window::footnote_reply(win, id, request, result);
                true
            }
            "footnotes-import-request" => {
                Window::start_footnotes_import(win, id, request);
                true
            }
            "footnotes-export-request" => {
                Window::start_footnotes_export(win, id, payload);
                true
            }
            _ => false,
        }
    }

    fn on_bridge_message(win: &SharedWindow, id: u64, result: &webkit2gtk::JavascriptResult) {
        let Some(value) = result.js_value() else {
            return;
        };
        let Some(raw) = value.to_json(0) else {
            return;
        };
        let Ok(payload) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        let Some(kind) = payload.get("type").and_then(Value::as_str) else {
            return;
        };

        if Window::handle_footnotes_message(win, id, kind, &payload) {
            return;
        }

        match kind {
            "window" => Window::handle_window_action(win, id, &payload),
            "recents-request" => {
                Window::js_call_tab(
                    win,
                    id,
                    "setRecents",
                    Some(json!({ "recents": Window::recent_files() })),
                );
            }
            "command" => {
                let command = payload
                    .get("command")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                Window::handle_chrome_command(win, command);
            }
            "select-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    if let Some(index) = Window::tab_index(win, tab) {
                        let notebook = win.borrow().notebook.clone();
                        notebook.set_current_page(Some(index as u32));
                    }
                }
            }
            "close-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    Window::close_tab_by_id(win, tab);
                }
            }
            "changed" => {
                let dirty = payload
                    .get("dirty")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let changed = {
                    let mut state = win.borrow_mut();
                    match state.tabs.iter_mut().find(|tab| tab.id == id) {
                        Some(tab) if tab.dirty != dirty => {
                            tab.dirty = dirty;
                            true
                        }
                        _ => false,
                    }
                };
                if changed {
                    Window::update_tab_label(win, id);
                    if Window::active_id(win) == Some(id) {
                        Window::update_title(win);
                    }
                }
            }
            "ui-state" => {
                let mode = payload.get("mode").and_then(Value::as_str);
                let theme = payload.get("theme").and_then(Value::as_str);
                let has_doc = payload.get("hasDoc").and_then(Value::as_bool);
                Window::update_ui_state(win, id, mode, theme, has_doc);
            }
            "save-request" => Window::request_save_tab(win, id, false, None),
            "save-as-request" => Window::request_save_tab(win, id, true, None),
            "autosave-request" => Window::autosave_tab(win, id),
            "open-request" => Window::ask_open(win),
            "open-folder-request" => Window::ask_open_folder(win),
            "companion-open-request" => Window::ask_open_companion(win),
            "companion-save" => Window::save_companion(win, id, &payload),
            "companion-close" => Window::close_companion(win, id),
            "companion-focus" => {
                let focused = payload
                    .get("focused")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id) {
                    tab.companion_focused = focused;
                }
            }
            "code-options" => {
                if let Some(encoding) = payload.get("encoding").and_then(Value::as_str) {
                    if is_known_encoding(encoding) {
                        if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id)
                        {
                            tab.encoding = encoding.to_string();
                        }
                    }
                }
            }
            "set-language" => {
                if let Some(language) = payload.get("language").and_then(Value::as_str) {
                    if files::is_known_language(language) {
                        if let Some(tab) = win.borrow_mut().tabs.iter_mut().find(|tab| tab.id == id)
                        {
                            tab.language = files::known_language(language);
                        }
                    }
                }
            }
            "set-kind" => {
                let kind =
                    files::document_kind_from_wire(payload.get("kind").and_then(Value::as_str));
                Window::set_untitled_kind(win, id, kind);
            }
            "jq-run" => {
                let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
                let filter = payload.get("filter").and_then(Value::as_str).unwrap_or(".");
                let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                let result = crate::jq::run(text, filter);
                Window::js_call_tab(
                    win,
                    id,
                    "jqResult",
                    Some(json!({
                        "request": request,
                        "ok": result.ok,
                        "output": result.output,
                        "error": result.error,
                        "missing": result.missing,
                        "install": result.install,
                    })),
                );
            }
            "binary-options" => {
                if let Some(mb) = payload.get("bufferMB").and_then(Value::as_u64) {
                    crate::hexview::set_buffer_bytes(mb.saturating_mul(1024 * 1024));
                    for tab in win.borrow_mut().tabs.iter_mut() {
                        tab.hex_cache = None;
                    }
                }
            }
            "binary-edit" => {
                let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
                let offset = payload.get("offset").and_then(Value::as_u64).unwrap_or(0);
                let data = payload
                    .get("data")
                    .and_then(Value::as_str)
                    .and_then(|text| base64::engine::general_purpose::STANDARD.decode(text).ok());
                if let Some(data) = data {
                    Window::apply_binary_edit(win, id, request, offset, &data);
                } else {
                    Window::js_call_tab(
                        win,
                        id,
                        "binaryEditError",
                        Some(json!({
                            "request": request,
                            "error": "Invalid byte payload",
                        })),
                    );
                }
            }
            "binary-as-text" => Window::open_binary_as_text(win, id),
            "hex-request" => {
                let is_binary = win
                    .borrow()
                    .tabs
                    .iter()
                    .find(|tab| tab.id == id)
                    .map(|tab| tab.kind == "binary")
                    .unwrap_or(false);
                if is_binary {
                    let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
                    let offset = payload.get("offset").and_then(Value::as_u64).unwrap_or(0);
                    let length = payload
                        .get("length")
                        .and_then(Value::as_u64)
                        .unwrap_or(crate::hexview::window_bytes());
                    Window::send_binary(win, id, request, offset, length, false);
                }
            }
            "hex-search" => {
                let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
                let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
                let mode = payload
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or("text");
                let start = payload.get("start").and_then(Value::as_u64).unwrap_or(0);
                let path = win
                    .borrow()
                    .tabs
                    .iter()
                    .find(|tab| tab.id == id)
                    .filter(|tab| tab.kind == "binary")
                    .and_then(|tab| tab.path.clone());
                let response = match path {
                    Some(path) => match crate::hexview::search(&path, query, mode, start) {
                        Ok(Some(hit)) => json!({
                            "request": request,
                            "ok": true,
                            "notFound": false,
                            "offset": hit.offset,
                            "length": hit.length,
                            "error": Value::Null,
                        }),
                        Ok(None) => json!({
                            "request": request,
                            "ok": false,
                            "notFound": true,
                            "offset": 0,
                            "length": 0,
                            "error": Value::Null,
                        }),
                        Err(message) => json!({
                            "request": request,
                            "ok": false,
                            "notFound": false,
                            "offset": 0,
                            "length": 0,
                            "error": message,
                        }),
                    },
                    None => json!({
                        "request": request,
                        "ok": false,
                        "notFound": false,
                        "offset": 0,
                        "length": 0,
                        "error": "No binary file is open",
                    }),
                };
                Window::js_call_tab(win, id, "hexSearchResult", Some(response));
            }
            "new-request" => {
                let doc_kind =
                    files::document_kind_from_wire(payload.get("kind").and_then(Value::as_str));
                Window::new_document(win, doc_kind);
            }
            "new-tab-request" => Window::new_document(win, "markdown"),
            "new-window-request" => Window::request_new_window(win),
            "reload-request" => Window::reload_tab(win, id, true),
            "close-request" => {
                Window::close_tab_by_id(win, id);
            }
            "set-ui-language" => {
                if let Some(locale) = payload.get("locale").and_then(Value::as_str) {
                    crate::i18n::set_locale(locale);
                    Window::rebuild_menu(win);
                }
            }
            "move-tab" => {
                let tab = payload.get("tab").and_then(Value::as_u64);
                let index = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize);
                if let (Some(tab), Some(index)) = (tab, index) {
                    Window::move_tab(win, tab, index);
                }
            }
            "set-tab-pinned" => {
                let tab = payload.get("tab").and_then(Value::as_u64);
                let pinned = payload.get("pinned").and_then(Value::as_bool);
                if let (Some(tab), Some(pinned)) = (tab, pinned) {
                    Window::set_tab_pinned(win, tab, pinned);
                }
            }
            "sidebar-set" => {
                let open = payload
                    .get("open")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                Window::set_sidebar_open(win, open, true);
            }
            "workspace-toc" => {
                if let Some(key) = payload.get("key").and_then(Value::as_str) {
                    let entries = payload
                        .get("entries")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    win.borrow_mut()
                        .workspace_tocs
                        .insert(key.to_string(), entries.clone());
                    Window::js_call_tab(
                        win,
                        SIDEBAR_ID,
                        "setWorkspaceToc",
                        Some(json!({"key": key, "entries": entries})),
                    );
                }
            }
            "open-workspace-toc" => {
                let key = payload
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let tab_id = payload
                    .get("tab")
                    .and_then(Value::as_u64)
                    .or_else(|| Window::active_id(win));
                if let Some(tab_id) = tab_id {
                    if let Some(index) = Window::tab_index(win, tab_id) {
                        let notebook = win.borrow().notebook.clone();
                        notebook.set_current_page(Some(index as u32));
                    }
                    let weak = Rc::downgrade(win);
                    glib::idle_add_local_once(move || {
                        if let Some(win) = weak.upgrade() {
                            Window::js_call_tab(
                                &win,
                                tab_id,
                                "openWorkspaceTocEntry",
                                Some(json!({"key": key})),
                            );
                        }
                    });
                }
            }
            "keep-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    Window::keep_tab(win, tab);
                }
            }
            "close-root" => {
                if let Some(path) = payload.get("path").and_then(Value::as_str) {
                    Window::remove_folder_root(win, path);
                }
            }
            "quit-request" => Window::request_quit_all(win),
            "open-path" => {
                let value = payload
                    .get("uri")
                    .or_else(|| payload.get("path"))
                    .and_then(Value::as_str);
                let preview = payload
                    .get("preview")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(path) = value.and_then(files::uri_to_path) {
                    if path.is_dir() {
                        Window::add_folder_root(win, path);
                    } else {
                        Window::open_project_file_mode(win, path, preview);
                    }
                }
            }
            "list-dir" => {
                let request = payload.get("id").and_then(Value::as_u64).unwrap_or(0);
                let path = payload
                    .get("path")
                    .and_then(Value::as_str)
                    .map(PathBuf::from);
                let entries = path.as_deref().map(directory_entries).unwrap_or_default();
                Window::js_call_tab(
                    win,
                    id,
                    "projectDir",
                    Some(json!({
                        "id": request,
                        "path": path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                        "entries": entries,
                    })),
                );
            }
            "open-external" => {
                if let Some(uri) = payload.get("uri").and_then(Value::as_str) {
                    Window::open_external(win, uri);
                }
            }
            "zoom" => {
                if let Some(level) = payload.get("level").and_then(Value::as_f64) {
                    Window::apply_zoom(win, level, Some(id));
                }
            }
            "export-data" => Window::handle_export_data(win, &payload),
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // JS helpers
    // ------------------------------------------------------------------
    fn js_call_active(win: &SharedWindow, function: &str, payload: Option<Value>) {
        if let Some(id) = Window::active_id(win) {
            Window::js_call_tab(win, id, function, payload);
        }
    }

    fn js_call_tab(win: &SharedWindow, id: u64, function: &str, payload: Option<Value>) {
        let script = match payload {
            None => format!("window.mdtool.{function}();"),
            Some(payload) => format!(
                "window.mdtool.{function}({});",
                serde_json::to_string(&payload).unwrap_or_else(|_| "null".to_string())
            ),
        };
        Window::eval_js_tab(win, id, &script, |_| {});
    }

    fn eval_js_tab<F>(win: &SharedWindow, id: u64, script: &str, callback: F)
    where
        F: FnOnce(Option<String>) + 'static,
    {
        let (webview, ready, debug) = {
            let state = win.borrow();
            if id == SIDEBAR_ID {
                (state.sidebar.clone(), state.sidebar_ready, state.debug)
            } else {
                let Some(tab) = state.tabs.iter().find(|tab| tab.id == id) else {
                    callback(None);
                    return;
                };
                (tab.webview.clone(), tab.ready, state.debug)
            }
        };
        if !ready {
            callback(None);
            return;
        }
        let script = script.to_string();
        webview.evaluate_javascript(
            &script,
            None,
            None,
            None::<&gio::Cancellable>,
            move |result| match result {
                Ok(value) if value.is_undefined() => callback(None),
                Ok(value) => callback(Some(value.to_str().to_string())),
                Err(error) => {
                    if debug {
                        eprintln!("mdview: JS evaluation failed: {error}");
                    }
                    callback(None);
                }
            },
        );
    }

    fn send_init_tab(win: &SharedWindow, id: u64) {
        let (system_theme, mode, theme, zoom, recents, welcome, roots, sidebar_open) = {
            let state = win.borrow();
            let tab = state.tabs.iter().find(|tab| tab.id == id);
            let welcome = tab
                .map(|tab| !tab.has_doc && tab.path.is_none())
                .unwrap_or(false);
            (
                state.system_theme.clone(),
                tab.map(|tab| tab.mode.clone())
                    .unwrap_or_else(|| state.mode.clone()),
                state.current_theme.clone(),
                state.zoom,
                Window::recent_files(),
                welcome,
                Window::workspace_roots_payload(&state),
                state.sidebar_open,
            )
        };
        Window::js_call_tab(
            win,
            id,
            "init",
            Some(json!({
                "systemTheme": system_theme,
                "mode": mode,
                "theme": theme,
                "zoom": zoom,
                "cwdHref": files::cwd_uri(),
                "recents": recents,
                "version": VERSION,
                "platform": "linux",
                "topInset": 32.0,
                "welcome": welcome,
                "workspace": true,
                "nativeSidebar": true,
                "showSidebar": false,
                "sidebarOnly": false,
                "sidebarOpen": sidebar_open,
                "roots": roots,
            })),
        );
        Window::sync_shell_ui(win);
    }

    fn send_init_sidebar(win: &SharedWindow) {
        let (system_theme, theme, zoom, sidebar_open, workspace, tocs, has_doc, kind) = {
            let state = win.borrow();
            let active_index = state.notebook.current_page().map(|index| index as usize);
            let current = active_index.and_then(|index| state.tabs.get(index));
            let active_id = current.map(|tab| tab.id).unwrap_or(0);
            let active_path = current
                .and_then(|tab| tab.path.as_ref())
                .map(|path| path.to_string_lossy().into_owned());
            let workspace = json!({
                "roots": Window::workspace_roots_payload(&state),
                "files": Window::workspace_files_payload(&state, active_id),
                "active": active_id,
                "activePath": active_path,
            });
            let tocs = state
                .workspace_tocs
                .iter()
                .map(|(key, entries)| json!({"key": key, "entries": entries}))
                .collect::<Vec<_>>();
            let has_doc = current.map(|tab| tab.has_doc).unwrap_or(false);
            let kind = current.map(|tab| tab.kind).unwrap_or("markdown");
            (
                state.system_theme.clone(),
                state.current_theme.clone(),
                state.zoom,
                state.sidebar_open,
                workspace,
                tocs,
                has_doc,
                kind,
            )
        };
        Window::js_call_tab(
            win,
            SIDEBAR_ID,
            "init",
            Some(json!({
                "systemTheme": system_theme,
                "mode": "split",
                "theme": theme,
                "zoom": zoom,
                "cwdHref": files::cwd_uri(),
                "recents": Vec::<Value>::new(),
                "version": VERSION,
                "platform": "linux",
                "topInset": 32.0,
                "welcome": false,
                "workspace": true,
                "sidebarOnly": true,
                "nativeSidebar": true,
                "showSidebar": true,
                "sidebarOpen": sidebar_open,
                "roots": workspace.get("roots").cloned().unwrap_or_else(|| json!([])),
                "workspaceData": workspace,
                "tocs": tocs,
                "hasDoc": has_doc,
                "canSave": has_doc && kind != "binary",
            })),
        );
    }

    fn recents_store_path() -> Option<PathBuf> {
        session::state_dir().map(|dir| dir.join("recents.json"))
    }

    fn read_recent_paths() -> Vec<PathBuf> {
        let Some(store) = Window::recents_store_path() else {
            return Vec::new();
        };
        let Ok(raw) = std::fs::read_to_string(store) else {
            return Vec::new();
        };
        let Ok(values) = serde_json::from_str::<Vec<Value>>(raw.as_str()) else {
            return Vec::new();
        };
        values
            .into_iter()
            .filter_map(|value| value.as_str().map(PathBuf::from))
            .collect()
    }

    fn recent_files() -> Vec<Value> {
        let mut entries = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for path in Window::read_recent_paths() {
            if !seen.insert(path.clone()) || !path.is_file() || !files::is_supported(&path) {
                continue;
            }
            entries.push(json!({
                "path": path.to_string_lossy(),
                "name": path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(),
                "dir": path.parent().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default(),
            }));
            if entries.len() >= 8 {
                break;
            }
        }
        entries
    }

    fn add_recent(path: &Path) {
        let mut paths: Vec<PathBuf> = Window::read_recent_paths()
            .into_iter()
            .filter(|existing| existing != path)
            .collect();
        paths.insert(0, path.to_path_buf());
        paths.retain(|existing| existing.is_file() && files::is_supported(existing));
        paths.truncate(8);
        let Some(store) = Window::recents_store_path() else {
            return;
        };
        if let Some(parent) = store.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let values: Vec<Value> = paths
            .iter()
            .map(|path| Value::String(path.to_string_lossy().into_owned()))
            .collect();
        if let Ok(text) = serde_json::to_string_pretty(&values) {
            let _ = files::write_text(&store, &format!("{text}\n"));
        }
    }

    pub fn toast(win: &SharedWindow, text: &str, kind: &str) {
        if let Some(id) = Window::active_id(win) {
            Window::toast_tab(win, id, text, kind);
        } else {
            eprintln!("mdview: {text}");
        }
    }

    fn toast_tab(win: &SharedWindow, id: u64, text: &str, kind: &str) {
        let ready = {
            let state = win.borrow();
            state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .map(|tab| tab.ready)
                .unwrap_or(false)
        };
        if ready {
            Window::js_call_tab(win, id, "toast", Some(json!({"text": text, "kind": kind})));
        } else {
            eprintln!("mdview: {text}");
        }
    }
}

const WINDOW_STATE_VERSION: u64 = 2;

fn window_state_path() -> Option<PathBuf> {
    session::state_dir().map(|dir| dir.join("window.json"))
}

/// Saved dimensions are logical pixels, so a window moved between displays with
/// different scaling keeps a sensible size. Only the size is persisted: Wayland
/// leaves window placement to the compositor, so there is no position to restore.
/// Older files used the client-side-decoration allocation, which grew the window
/// on every launch; they are ignored so the geometry is reset once.
fn load_saved_window_geometry() -> Option<WindowGeometry> {
    let text = std::fs::read_to_string(window_state_path()?).ok()?;
    let value = serde_json::from_str::<Value>(&text).ok()?;
    if value.get("version").and_then(Value::as_u64) != Some(WINDOW_STATE_VERSION) {
        return None;
    }
    let width = value.get("width").and_then(Value::as_i64)?;
    let height = value.get("height").and_then(Value::as_i64)?;
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(WindowGeometry {
        width: width.min(10000) as i32,
        height: height.min(10000) as i32,
    })
}

fn save_window_geometry(win: &SharedWindow) {
    let geometry = win.borrow().geometry;
    if geometry.width <= 0 || geometry.height <= 0 {
        return;
    }
    let Some(path) = window_state_path() else {
        return;
    };
    let payload = json!({
        "version": WINDOW_STATE_VERSION,
        "width": geometry.width,
        "height": geometry.height,
    });
    let Ok(text) = serde_json::to_string_pretty(&payload) else {
        return;
    };
    let _ = files::write_text(&path, &format!("{text}\n"));
}

fn window_maximized_or_fullscreen(window: &gtk::ApplicationWindow) -> bool {
    if window.is_maximized() {
        return true;
    }
    window
        .window()
        .map(|gdk_window| {
            let state = gdk_window.state();
            state.contains(gdk::WindowState::MAXIMIZED)
                || state.contains(gdk::WindowState::FULLSCREEN)
        })
        .unwrap_or(false)
}

fn is_external_scheme(uri: &str) -> bool {
    let scheme = uri.split(':').next().unwrap_or("").to_lowercase();
    scheme == "http" || scheme == "https" || scheme == "mailto"
}

fn is_known_encoding(value: &str) -> bool {
    matches!(
        value,
        "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "latin1"
    )
}

fn directory_entries(directory: &Path) -> Vec<Value> {
    let Ok(read_dir) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut entries: Vec<PathBuf> = read_dir.flatten().map(|entry| entry.path()).collect();
    entries.sort_by(|a, b| {
        let a_dir = a.is_dir();
        let b_dir = b.is_dir();
        let a_name = a
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let b_name = b
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        b_dir.cmp(&a_dir).then_with(|| a_name.cmp(&b_name))
    });
    entries
        .into_iter()
        .map(|path| {
            json!({
                "name": path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default(),
                "path": path.to_string_lossy(),
                "uri": files::file_uri(&path),
                "dir": path.is_dir(),
            })
        })
        .collect()
}

fn background_color(theme: &str) -> &'static str {
    if theme == "dark" {
        "#0e1116"
    } else {
        "#ffffff"
    }
}

fn sidebar_background_color(theme: &str) -> &'static str {
    if theme == "dark" {
        "#151a21"
    } else {
        "#f7f8fa"
    }
}

fn detect_system_theme() -> String {
    let Some(settings) = gtk::Settings::default() else {
        return "light".to_string();
    };
    if settings.is_gtk_application_prefer_dark_theme() {
        return "dark".to_string();
    }
    if settings
        .gtk_theme_name()
        .map(|name| name.to_lowercase().contains("dark"))
        .unwrap_or(false)
    {
        return "dark".to_string();
    }
    "light".to_string()
}

fn header_button(icon: &str, tooltip: &str) -> gtk::Button {
    let button = gtk::Button::new();
    let image = gtk::Image::from_icon_name(Some(icon), gtk::IconSize::Button);
    button.set_image(Some(&image));
    button.set_tooltip_text(Some(tooltip));
    button.set_focus_on_click(false);
    button.set_relief(gtk::ReliefStyle::None);
    button
}

fn window_chip(icon: &str, tooltip: &str, extra_class: Option<&str>) -> gtk::Button {
    let button = header_button(icon, tooltip);
    button.style_context().add_class("window-chip");
    if let Some(extra) = extra_class {
        button.style_context().add_class(extra);
    }
    button
}

fn install_filters(chooser: &impl IsA<gtk::FileChooser>) {
    let supported = gtk::FileFilter::new();
    supported.set_name(Some(crate::i18n::tr("Markdown, CSV, Todo and DOT files")));
    for pattern in [
        "*.md",
        "*.markdown",
        "*.mdown",
        "*.mkd",
        "*.mdx",
        "*.txt",
        "*.csv",
        "*.tsv",
        "*.tab",
        "*.todo",
        "*.todotxt",
        "todo.txt",
        "*.todo.txt",
        "*.dot",
        "*.gv",
    ] {
        supported.add_pattern(pattern);
    }
    chooser.add_filter(supported);

    let markdown = gtk::FileFilter::new();
    markdown.set_name(Some(crate::i18n::tr("Markdown files")));
    for pattern in ["*.md", "*.markdown", "*.mdown", "*.mkd", "*.mdx", "*.txt"] {
        markdown.add_pattern(pattern);
    }
    chooser.add_filter(markdown);

    let csv_filter = gtk::FileFilter::new();
    csv_filter.set_name(Some(crate::i18n::tr("CSV and TSV files")));
    for pattern in ["*.csv", "*.tsv", "*.tab"] {
        csv_filter.add_pattern(pattern);
    }
    chooser.add_filter(csv_filter);

    let todo_filter = gtk::FileFilter::new();
    todo_filter.set_name(Some(crate::i18n::tr("Todo.txt files")));
    for pattern in ["*.todo", "*.todotxt", "todo.txt", "*.todo.txt", "done.txt"] {
        todo_filter.add_pattern(pattern);
    }
    chooser.add_filter(todo_filter);

    let dot_filter = gtk::FileFilter::new();
    dot_filter.set_name(Some(crate::i18n::tr("Graphviz DOT files")));
    for pattern in ["*.dot", "*.gv"] {
        dot_filter.add_pattern(pattern);
    }
    chooser.add_filter(dot_filter);

    let everything = gtk::FileFilter::new();
    everything.set_name(Some(crate::i18n::tr("All files")));
    everything.add_pattern("*");
    chooser.add_filter(everything);
}
