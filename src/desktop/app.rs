//! Document model, save pipeline and bridge protocol for the desktop shells.
//!
//! macOS (AppKit/WKWebView) and Windows (Win32/WebView2) share this module; each
//! platform provides a `backend` module with the same functions and a `PLATFORM`
//! name. Linux keeps its own GTK implementation in `src/window.rs`. The browser
//! side — the HTML shell, the editor and the preview — is the same everywhere.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{json, Value};

use crate::exporter::build_export;
use crate::files;
use crate::i18n;
#[cfg(target_os = "macos")]
use crate::macos::{backend, recents, PLATFORM};
use crate::session;
#[cfg(target_os = "windows")]
use crate::windows::{backend, recents, PLATFORM};
use crate::{APP_NAME, VERSION};
use base64::Engine as _;

/// Window id used by the single-window shells (Windows keeps one window).
const WIN: u64 = 1;
/// Native WebView id reserved for the persistent workspace sidebar on Windows.
const SIDEBAR_VIEW_ID: u64 = u64::MAX;

/// Request ids are shared by every window in the process. The native shells
/// deliver JavaScript results, dialog answers and timer callbacks by this id
/// without always knowing the window, so it must be unique across windows.
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

thread_local! {
    /// Workspace of every open window, keyed by native window id. This lives
    /// outside the app registry so `App::save_session` can rewrite the whole
    /// multi-window session without borrowing the registry re-entrantly.
    static WINDOW_SESSIONS: RefCell<Vec<(u64, session::Session)>> =
        const { RefCell::new(Vec::new()) };
}

fn write_window_sessions(windows: &[(u64, session::Session)]) {
    let ordered = windows.iter().map(|(_, workspace)| workspace.clone()).collect::<Vec<_>>();
    session::save_windows(&ordered);
}

/// Register a window's workspace before it starts saving. The list is ordered
/// by native window id so restored windows keep their original order.
pub fn register_window_session(win: u64, workspace: session::Session) {
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        if let Some(entry) = windows.iter_mut().find(|(id, _)| *id == win) {
            entry.1 = workspace;
        } else {
            windows.push((win, workspace));
        }
        windows.sort_by_key(|(id, _)| *id);
        write_window_sessions(&windows);
    });
}

/// Update a window that is already part of the persisted set. Normal saves use
/// this path; a window that was just closed must not silently re-register when
/// its remaining callbacks flush state during app termination.
fn update_window_session(win: u64, workspace: session::Session) {
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        if let Some(entry) = windows.iter_mut().find(|(id, _)| *id == win) {
            entry.1 = workspace;
            write_window_sessions(&windows);
        }
    });
}

/// Remove a closed window from the persisted set. Kept windows are rewritten
/// immediately, so quitting after closing one window cannot restore it.
pub fn unregister_window_session(win: u64) {
    WINDOW_SESSIONS.with(|slot| {
        let mut windows = slot.borrow_mut();
        windows.retain(|(id, _)| *id != win);
        write_window_sessions(&windows);
    });
}

/// Chrome heights, mirrored by the native shell and the web UI, used to inset
/// the content so it starts below the overlaying title bar.
const HEADER_HEIGHT: f64 = 32.0;

#[derive(Clone)]
enum PendingDoc {
    Path(PathBuf),
    CodePath(PathBuf),
    BinaryPath(PathBuf),
    DraftPath(PathBuf),
    Empty(&'static str),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Confirm {
    Cancel,
    Reject,
    Accept,
}

impl Confirm {
    fn from_code(code: i32) -> Self {
        match code {
            2 => Confirm::Accept,
            1 => Confirm::Reject,
            _ => Confirm::Cancel,
        }
    }
}

type Then = Option<Box<dyn FnOnce(&mut App, bool)>>;
type JsCallback = Box<dyn FnOnce(&mut App, Option<String>)>;
type PathCallback = Box<dyn FnOnce(&mut App, Option<PathBuf>)>;
type ConfirmCallback = Box<dyn FnOnce(&mut App, Confirm)>;
type TimerCallback = Box<dyn FnOnce(&mut App)>;

struct Tab {
    id: u64,
    ready: bool,
    pending: Option<PendingDoc>,
    path: Option<PathBuf>,
    /// Temporary backing file for an untitled document, created so the draft
    /// survives closing the app until the user saves it under a real name.
    draft_path: Option<PathBuf>,
    untitled_kind: &'static str,
    kind: &'static str,
    mode: String,
    language: &'static str,
    encoding: String,
    preview: bool,
    /// Pinned tabs stay at the front of the strip, ignore preview reuse and
    /// cannot be closed from the strip by accident.
    pinned: bool,
    /// Current editor text, kept so logical tabs can share one WebView.
    text: String,
    saved_text: String,
    eol: String,
    dirty: bool,
    has_doc: bool,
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
    hex_cache: Option<crate::hexview::Cache>,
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

pub struct App {
    win: u64,
    tabs: Vec<Tab>,
    active: u64,
    next_tab: u64,
    session_ready: bool,

    mode: String,
    theme: String,
    system_theme: String,
    zoom: f64,

    assets: PathBuf,
    index_uri: String,
    debug: bool,

    /// Folder opened as a project. Project windows never touch the document
    /// session; each folder runs in its own process/window.
    project: Option<PathBuf>,
    /// Folder roots shown in the workspace sidebar.
    roots: Vec<PathBuf>,

    /// In a project window all logical tabs share one native WebView. These
    /// fields track that view instead of one native tab per document.
    view_id: u64,
    view_ready: bool,
    /// Windows hosts the workspace tree in a second persistent WebView so
    /// document/tab changes never repaint the sidebar.
    native_sidebar: bool,
    sidebar_view_id: u64,
    sidebar_ready: bool,
    sidebar_open: bool,
    sidebar_transition: u64,
    workspace_tocs: HashMap<String, Value>,

    saving: bool,
    closing: bool,
    force_close: bool,
    quitting: bool,

    js_callbacks: HashMap<u64, JsCallback>,
    path_callbacks: HashMap<u64, PathCallback>,
    confirm_callbacks: HashMap<u64, ConfirmCallback>,
    timers: HashMap<u64, TimerCallback>,

    cli_paths: Vec<String>,
    smoke: bool,
    /// Workspace loaded for this window before launch. The macOS shell restores
    /// one App per persisted window and hands each its own workspace.
    initial_session: Option<session::Session>,
}

impl App {
    pub fn new(
        assets: PathBuf,
        debug: bool,
        cli_paths: Vec<String>,
        smoke: bool,
        project: Option<PathBuf>,
    ) -> Self {
        let index_uri = files::file_uri(&assets.join("index.html"));
        let project =
            project.map(|path| files::normalize_path(&path.to_string_lossy()));
        let roots = project.iter().cloned().collect();
        Self {
            win: WIN,
            tabs: Vec::new(),
            active: 0,
            next_tab: 1,
            session_ready: false,
            mode: "split".to_string(),
            theme: "light".to_string(),
            system_theme: "light".to_string(),
            zoom: 1.0,
            assets,
            index_uri,
            debug,
            project,
            roots,
            view_id: 0,
            view_ready: false,
            native_sidebar: cfg!(target_os = "windows"),
            sidebar_view_id: if cfg!(target_os = "windows") {
                SIDEBAR_VIEW_ID
            } else {
                0
            },
            sidebar_ready: false,
            sidebar_open: true,
            sidebar_transition: 0,
            workspace_tocs: HashMap::new(),
            saving: false,
            closing: false,
            force_close: false,
            quitting: false,
            js_callbacks: HashMap::new(),
            path_callbacks: HashMap::new(),
            confirm_callbacks: HashMap::new(),
            timers: HashMap::new(),
            cli_paths,
            smoke,
            initial_session: None,
        }
    }

    pub fn set_window(&mut self, win: u64) {
        self.win = win;
    }

    pub fn set_initial_session(&mut self, workspace: session::Session) {
        self.initial_session = Some(workspace);
    }

    /// Publish this window's workspace to the shared session file.
    pub fn register_session(&self) {
        register_window_session(self.win, self.workspace_session());
    }

    /// Register the workspace that was loaded for this window before launch,
    /// so a crash during startup cannot replace the saved windows with empties.
    pub fn register_initial_session(&self) {
        if let Some(workspace) = &self.initial_session {
            register_window_session(self.win, workspace.clone());
        } else {
            self.register_session();
        }
    }

    /// Persist a window on demand, for example just before the app quits.
    pub fn persist_session(&self) {
        self.save_session();
    }

    /// True while a native request belonging to this window is outstanding.
    pub fn handles_request(&self, request: u64) -> bool {
        self.js_callbacks.contains_key(&request)
            || self.path_callbacks.contains_key(&request)
            || self.confirm_callbacks.contains_key(&request)
            || self.timers.contains_key(&request)
    }

    pub fn quit_blocked(&self) -> bool {
        !self.path_callbacks.is_empty() || !self.confirm_callbacks.is_empty() || self.saving
    }

    pub fn has_dirty_documents(&self) -> bool {
        self.tabs.iter().any(|tab| tab.dirty)
    }

    // ------------------------------------------------------------------
    // Startup and window
    // ------------------------------------------------------------------
    pub fn launch(&mut self) {
        self.system_theme = if backend::system_is_dark() {
            "dark".to_string()
        } else {
            "light".to_string()
        };
        self.theme = self.system_theme.clone();

        let icon = self.assets.join("icon-1024.png");
        if icon.is_file() {
            backend::set_app_icon(&icon.to_string_lossy());
        }

        let saved_frame = self.initial_session.as_ref().and_then(|session| session.frame);
        backend::create_window(self.win);
        if let Some(frame) = saved_frame {
            backend::window_set_frame(self.win, frame);
        }
        backend::window_apply_theme(self.win, &self.theme);
        backend::window_sync_mode(self.win, &self.mode);

        let cli_paths = std::mem::take(&mut self.cli_paths);
        // The workspace uses one native WebView for every document. Keep a
        // permanent welcome tab so closing the last document leaves a clean
        // window instead of destroying it.
        self.view_id = 1;
        backend::tab_create(self.win, self.view_id, &self.index_uri);
        backend::tab_load(self.win, self.view_id, &self.index_uri);
        backend::tab_set_zoom(self.win, self.view_id, self.zoom);
        backend::tab_set_background(self.win, self.view_id, background_color(&self.theme));
        if self.native_sidebar {
            let sidebar = self.sidebar_view_id;
            backend::sidebar_attach(self.win, sidebar);
            backend::tab_create(self.win, sidebar, &self.index_uri);
            backend::tab_load(self.win, sidebar, &self.index_uri);
            backend::tab_set_zoom(self.win, sidebar, 1.0);
            backend::tab_set_background(
                self.win,
                sidebar,
                sidebar_background_color(&self.theme),
            );
        }
        backend::tab_select(self.win, self.view_id);
        backend::tab_set_bar_visible(self.win, false);
        self.add_tab(None, true, false);

        // The macOS shell restores one App per persisted window and hands each
        // its own workspace. A cold launch with file/folder arguments still
        // restores the saved windows and adds those arguments to the first one.
        let launch_project = self.project.clone();
        let had_initial_session = self.initial_session.is_some();
        if let Some(workspace) = self.initial_session.take() {
            self.restore_workspace(workspace);
        }
        if let Some(root) = launch_project {
            self.add_folder_root(root);
        }
        if !cli_paths.is_empty() {
            for path in cli_paths {
                let path = PathBuf::from(path);
                if path.is_dir() {
                    self.add_folder_root(path);
                } else {
                    self.open_path(path);
                }
            }
        } else if !had_initial_session && self.project.is_none() {
            self.restore_session();
        }
        self.update_chrome();
        // Explicit registration here covers shells that do not pre-register
        // restored windows (Windows keeps a single window). Later saves only
        // update an existing entry, so a closing window cannot re-register.
        self.register_session();
        self.session_ready = true;
        self.save_session();
        backend::present(self.win);

        if self.smoke {
            // MDVIEW_SMOKE=1 prints a JSON summary and exits; "close" and "quit"
            // exercise the native window/termination paths.
            let mode = std::env::var("MDVIEW_SMOKE").unwrap_or_default();
            let close_document = mode == "close-doc";
            let timer_mode = mode.clone();
            if mode == "code-delay" {
                let request = self.new_request();
                self.timers.insert(
                    request,
                    Box::new(|app| {
                        let id = app.active;
                        app.eval_js(
                            id,
                            "if (window.__mdview) { var t = window.__mdview.state.theme; window.__mdview.applyTheme(t === 'dark' ? 'light' : 'dark', { persist: false }); }",
                            Box::new(|_, _| {}),
                        );
                    }),
                );
                backend::later(self.win, request, 900);
            }
            let request = self.new_request();
            self.timers.insert(
                request,
                Box::new(move |app| match timer_mode.as_str() {
                    "close" => app.close_window_soon(),
                    "quit" => backend::app_terminate(),
                    "code-delay" | "observe" => App::run_smoke_observe(app),
                    _ => App::run_smoke(app),
                }),
            );
            backend::later(self.win, request, 2500);
            if close_document {
                let request = self.new_request();
                self.timers.insert(
                    request,
                    Box::new(|app| {
                        let id = app.active;
                        app.close_tab_by_id(id);
                    }),
                );
                backend::later(self.win, request, 1000);
            }
            if mode == "close-key" {
                let request = self.new_request();
                self.timers.insert(
                    request,
                    Box::new(|app| {
                        let id = app.active;
                        app.eval_js(
                            id,
                            "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true }));",
                            Box::new(|_, _| {}),
                        );
                    }),
                );
                backend::later(self.win, request, 1000);
            }
            if mode == "new-window-key" {
                let request = self.new_request();
                self.timers.insert(
                    request,
                    Box::new(|app| {
                        let id = app.active;
                        app.eval_js(
                            id,
                            "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));",
                            Box::new(|_, _| {}),
                        );
                    }),
                );
                backend::later(self.win, request, 1000);
            }
            if mode == "new-window-command" {
                let request = self.new_request();
                self.timers.insert(
                    request,
                    Box::new(|app| {
                        app.on_command(app.win, 0, backend::CMD_NEW_WINDOW);
                    }),
                );
                backend::later(self.win, request, 1000);
            }
        }
    }

    fn run_smoke_observe(app: &mut App) {
        App::run_smoke_inner(app, false);
    }

    fn run_smoke(app: &mut App) {
        App::run_smoke_inner(app, true);
    }

    fn run_smoke_inner(app: &mut App, toggle_theme: bool) {
        let id = app.active;
        let script = if toggle_theme {
            "(function () { \
            var initialTheme = window.__mdview ? window.__mdview.state.theme : null; \
            if (window.__mdview) { \
                window.__mdview.applyTheme(initialTheme === 'dark' ? 'light' : 'dark', \
                                           { persist: false }); \
            } \
            return JSON.stringify({title: document.title, \
            initialTheme: initialTheme, \
            background: getComputedStyle(document.body).backgroundColor, \
            booted: !!window.__mdview, \
            editor: !!(window.__mdview && window.__mdview.editor), \
            hasDoc: !!(window.__mdview && window.__mdview.state.hasDoc), \
            mode: window.__mdview ? window.__mdview.state.mode : null, \
            theme: window.__mdview ? window.__mdview.state.theme : null, \
            platform: document.documentElement.dataset.platform || '', \
            workspace: window.__mdview ? window.__mdview.state.workspace : false, \
            roots: window.__mdview ? window.__mdview.state.roots.length : -1, \
            openFiles: window.__mdview ? window.__mdview.state.workspaceFiles.length : -1, \
            sidebar: (window.__mdview && window.__mdview.state.nativeSidebar) \
                ? true : (document.getElementById('project-sidebar') \
                ? !document.getElementById('project-sidebar').hidden : false), \
            welcome: document.getElementById('welcome') \
                ? !document.getElementById('welcome').hidden : false, \
            welcomeClass: document.body.classList.contains('empty'), \
            tabsHidden: document.getElementById('tabs-panel') \
                ? document.getElementById('tabs-panel').hidden : false, \
            codeView: document.getElementById('code-editor') \
                ? !document.getElementById('code-editor').hidden : false, \
            codeHighlight: document.getElementById('code-highlight') \
                ? document.getElementById('code-highlight').textContent.length : -1, \
            codeSpans: document.querySelectorAll('#code-highlight-code span').length, \
            codeColor: document.getElementById('code-highlight-code') \
                ? getComputedStyle(document.getElementById('code-highlight-code')).color : '', \
            codeInput: document.getElementById('code-input') \
                ? document.getElementById('code-input').value.length : -1, \
            modKeys: Array.from(document.querySelectorAll('#shortcuts kbd')) \
                .filter((k) => k.textContent.indexOf('⌘') >= 0).length, \
            openHint: document.querySelector('#welcome kbd') \
                ? document.querySelector('#welcome kbd').textContent : '', \
            status: document.getElementById('status-stats') \
                ? document.getElementById('status-stats').textContent : '', \
            mermaid: document.querySelectorAll('#preview .mermaid svg').length, \
            math: document.querySelectorAll('#preview .katex').length, \
            code: document.querySelectorAll('#preview pre code.hljs').length, \
            previewLength: document.getElementById('preview') \
                ? document.getElementById('preview').innerHTML.length : -1, \
            image: (function () { \
                var img = document.querySelector('#preview img'); \
                return img ? {complete: img.complete, width: img.naturalWidth} : null; \
            })(), \
            storage: (function () { \
                try { \
                    localStorage.setItem('mdview.smoke', '1'); \
                    var ok = localStorage.getItem('mdview.smoke') === '1'; \
                    localStorage.removeItem('mdview.smoke'); \
                    return ok; \
                } catch (error) { \
                    return false; \
                } \
            })()}); \
        })()"
        } else {
            "(function () { \
            return JSON.stringify({title: document.title, \
            initialTheme: window.__mdview ? window.__mdview.state.theme : null, \
            background: getComputedStyle(document.body).backgroundColor, \
            theme: window.__mdview ? window.__mdview.state.theme : null, \
            codeView: document.getElementById('code-editor') \
                ? !document.getElementById('code-editor').hidden : false, \
            codeHighlight: document.getElementById('code-highlight') \
                ? document.getElementById('code-highlight').textContent.length : -1, \
            codeSpans: document.querySelectorAll('#code-highlight-code span').length, \
            codeColor: document.getElementById('code-highlight-code') \
                ? getComputedStyle(document.getElementById('code-highlight-code')).color : '', \
            codeInput: document.getElementById('code-input') \
                ? document.getElementById('code-input').value.length : -1 \
            }); \
        })()"
        };
        app.eval_js(
            id,
            script,
            Box::new(|_, value| match value {
                Some(value) => {
                    println!("esp smoke: {value}");
                    #[cfg(target_os = "windows")]
                    crate::windows::finish_smoke(0);
                    #[cfg(not(target_os = "windows"))]
                    std::process::exit(0);
                }
                None => {
                    eprintln!("esp smoke: could not evaluate the page");
                    #[cfg(target_os = "windows")]
                    crate::windows::finish_smoke(1);
                    #[cfg(not(target_os = "windows"))]
                    std::process::exit(1);
                }
            }),
        );
    }

    // ------------------------------------------------------------------
    // Tabs
    // ------------------------------------------------------------------
    fn tab(&self, id: u64) -> Option<&Tab> {
        self.tabs.iter().find(|tab| tab.id == id)
    }

    fn tab_mut(&mut self, id: u64) -> Option<&mut Tab> {
        self.tabs.iter_mut().find(|tab| tab.id == id)
    }

    fn active_tab(&self) -> Option<&Tab> {
        self.tab(self.active)
    }

    fn active_has_doc(&self) -> bool {
        self.active_tab().map(|tab| tab.has_doc).unwrap_or(false)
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

    fn add_tab(&mut self, pending: Option<PendingDoc>, activate: bool, preview: bool) -> u64 {
        let id = self.next_tab;
        self.next_tab += 1;

        let inherited_mode = self
            .active_tab()
            .map(|tab| tab.mode.clone())
            .unwrap_or_else(|| self.mode.clone());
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

        self.tabs.push(Tab {
            id,
            ready: self.view_ready,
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
            text: String::new(),
            saved_text: String::new(),
            eol: "\n".to_string(),
            dirty: false,
            has_doc,
            missing_notified: false,
            external_seen: None,
            companion: None,
            companion_focused: false,
            hex_offset: 0,
            hex_length: crate::hexview::window_bytes(),
            hex_cache: None,
        });
        self.update_tab_label(id);

        self.update_tab_bar();

        if activate {
            self.select_tab(id);
        }
        self.save_session();
        id
    }

    fn select_tab(&mut self, id: u64) {
        if self.tab(id).is_none() {
            return;
        }
        if self.active == id {
            self.update_title();
            self.update_chrome();
            self.sync_project_tabs();
            return;
        }
        self.active = id;
        let mode = self
            .tab(id)
            .map(|tab| tab.mode.clone())
            .unwrap_or_else(|| self.mode.clone());
        self.mode = mode.clone();
        backend::window_sync_mode(self.win, &mode);
        if self.view_ready {
            self.js_call(id, "setViewMode", Some(json!({"mode": mode})));
        }
        self.update_title();
        self.update_chrome();
        self.sync_project_tabs();
        self.activate_project_tab(id, None);
        if self.view_ready {
            backend::tab_focus(self.win, self.view_id);
        }
        self.save_session();
    }

    fn tab_index(&self, id: u64) -> Option<usize> {
        self.tabs.iter().position(|tab| tab.id == id)
    }

    fn pinned_count(&self) -> usize {
        self.tabs.iter().filter(|tab| tab.pinned).count()
    }

    /// Move a tab to `index` (its final position in the full strip). Pinned
    /// tabs stay in the pinned group at the front and unpinned tabs stay after
    /// them; an out-of-group target is clamped to the nearest valid slot.
    fn reorder_tab(&mut self, id: u64, index: usize) -> bool {
        let Some(from) = self.tab_index(id) else {
            return false;
        };
        let len = self.tabs.len();
        if len <= 1 {
            return false;
        }
        let pinned = self.tabs[from].pinned;
        let pinned_total = self.pinned_count();
        let (min, max) = if pinned {
            (0, pinned_total.saturating_sub(1))
        } else {
            (pinned_total, len - 1)
        };
        let target = index.clamp(min, max);
        if target == from {
            return false;
        }
        let tab = self.tabs.remove(from);
        self.tabs.insert(target, tab);
        true
    }

    fn sync_tab_order_to_backend(&mut self, id: u64) {
        let _ = id;
        self.sync_project_tabs();
        self.save_session();
    }

    pub fn move_tab(&mut self, id: u64, index: usize) {
        if self.reorder_tab(id, index) {
            self.sync_tab_order_to_backend(id);
        }
    }

    fn keep_tab(&mut self, id: u64) {
        let changed = match self.tab_mut(id) {
            Some(tab) if tab.preview => {
                tab.preview = false;
                true
            }
            _ => false,
        };
        if changed {
            self.update_tab_label(id);
            self.save_session();
        }
    }

    pub fn set_tab_pinned(&mut self, id: u64, pinned: bool) {
        let Some(index) = self.tab_index(id) else {
            return;
        };
        if self.tabs[index].pinned == pinned {
            return;
        }
        {
            let tab = &mut self.tabs[index];
            tab.pinned = pinned;
            if pinned {
                // A pinned document is no longer an ephemeral single-click
                // preview target.
                tab.preview = false;
            }
        }
        let pinned_total = self.pinned_count();
        let target = if pinned {
            pinned_total.saturating_sub(1)
        } else {
            pinned_total
        };
        let tab = self.tabs.remove(index);
        self.tabs.insert(target, tab);
        self.sync_project_tabs();
        self.save_session();
    }

    fn activate_project_tab(&mut self, id: u64, text: Option<String>) {
        if let Some(text) = text {
            if let Some(tab) = self.tab_mut(id) {
                tab.text = text;
            }
        }
        if !self.view_ready {
            return;
        }
        let (has_doc, pending, path) = match self.tab(id) {
            Some(tab) => (tab.has_doc, tab.pending.clone(), tab.path.clone()),
            None => return,
        };
        if !has_doc {
            self.js_call(id, "showWelcome", None);
            return;
        }
        self.unwatch_tab(id);
        match pending {
            Some(PendingDoc::Path(path))
            | Some(PendingDoc::CodePath(path))
            | Some(PendingDoc::BinaryPath(path)) => {
                self.load_path(id, &path);
            }
            Some(PendingDoc::DraftPath(path)) => {
                self.load_draft_path(id, &path);
            }
            Some(PendingDoc::Empty(_)) => {
                self.load_empty(id);
            }
            None => {
                let text = self.tab(id).map(|tab| tab.text.clone()).unwrap_or_default();
                self.send_document(id, &text, false);
                if let Some(path) = path {
                    self.watch_tab(id, Some(&path));
                }
                self.update_title();
                self.update_chrome();
            }
        }
        self.sync_project_tabs();
    }

    fn top_inset(&self) -> f64 {
        HEADER_HEIGHT
    }

    fn update_tab_bar(&mut self) {
        backend::tab_set_bar_visible(self.win, false);
        self.sync_project_tabs();
    }

    fn root_for_path(&self, path: &Path) -> Option<&Path> {
        self.roots
            .iter()
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.as_os_str().len())
            .map(PathBuf::as_path)
    }

    fn add_folder_root(&mut self, path: PathBuf) {
        let normalized = files::normalize_path(&path.to_string_lossy());
        if !normalized.is_dir() {
            self.toast(
                &format!("Folder not found: {}", normalized.display()),
                "error",
            );
            return;
        }
        if self.roots.iter().any(|root| root == &normalized) {
            self.sync_project_tabs();
            return;
        }
        self.roots.push(normalized.clone());
        if self.project.is_none() {
            self.project = Some(normalized);
        }
        self.sync_project_tabs();
        self.save_session();
    }

    fn remove_folder_root(&mut self, path: &str) {
        let normalized = files::normalize_path(path);
        self.roots.retain(|root| root != &normalized);
        if self.project.as_deref() == Some(normalized.as_path()) {
            self.project = self.roots.first().cloned();
        }
        self.sync_project_tabs();
        self.save_session();
    }

    fn workspace_payload(&self) -> Value {
        let files: Vec<Value> = self
            .tabs
            .iter()
            .filter(|tab| tab.has_doc || tab.path.is_some() || tab.draft_path.is_some())
            .map(|tab| {
                json!({
                    "id": tab.id,
                    "title": Self::tab_name(tab),
                    "dirty": tab.dirty,
                    "preview": tab.preview,
                    "path": tab.path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                    "draftPath": tab.draft_path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                    "tooltip": tab.path.as_ref().map(|path| path.to_string_lossy().into_owned()).unwrap_or_default(),
                    "active": tab.id == self.active,
                })
            })
            .collect();
        let roots: Vec<Value> = self
            .roots
            .iter()
            .map(|root| {
                json!({
                    "path": root.to_string_lossy(),
                    "name": root
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_else(|| root.to_string_lossy().into_owned()),
                })
            })
            .collect();
        let active = self.active;
        let active_path = self
            .active_tab()
            .and_then(|tab| tab.path.as_ref())
            .map(|path| path.to_string_lossy().into_owned());
        json!({
            "roots": roots,
            "files": files,
            "active": active,
            "activePath": active_path,
        })
    }

    fn sync_project_tabs(&mut self) {
        if self.active == 0 {
            return;
        }
        let workspace = self.workspace_payload();
        let active = self.active;
        self.js_call(active, "setWorkspace", Some(workspace.clone()));
        self.js_call_sidebar("setWorkspace", Some(workspace));
    }

    fn update_tab_label(&mut self, id: u64) {
        let _ = id;
        self.sync_project_tabs();
    }

    fn update_title(&mut self) {
        let root_name = |root: &Path| {
            root.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| root.to_string_lossy().into_owned())
        };
        let project = self
            .active_tab()
            .and_then(|tab| tab.path.as_deref())
            .and_then(|path| self.root_for_path(path))
            .map(root_name)
            .or_else(|| self.project.as_deref().map(root_name));
        let title = match self.active_tab() {
            Some(tab) if tab.has_doc => {
                let mark = if tab.dirty { "• " } else { "" };
                match &project {
                    Some(project) => {
                        format!("{mark}{} — {project} — {APP_NAME}", Self::tab_name(tab))
                    }
                    None => format!("{mark}{} — {APP_NAME}", Self::tab_name(tab)),
                }
            }
            _ => match project {
                Some(project) => format!("{project} — {APP_NAME}"),
                None => APP_NAME.to_string(),
            },
        };
        backend::window_set_title(self.win, &title);
    }

    fn update_chrome(&mut self) {
        let (has_doc, has_path, dirty) = match self.active_tab() {
            Some(tab) => (tab.has_doc, tab.path.is_some(), tab.dirty),
            None => (false, false, false),
        };
        let save_enabled = has_doc
            && self
                .active_tab()
                .map(|tab| !matches!(tab.kind, "binary" | "pdf" | "epub" | "cbz"))
                .unwrap_or(false);
        backend::window_set_doc_state(self.win, has_doc, has_path, dirty, save_enabled);
        let transparent_header = self
            .active_tab()
            .map(|tab| tab.kind != "csv")
            .unwrap_or(true);
        backend::window_set_header_transparent(self.win, transparent_header);
        let image_doc = self
            .active_tab()
            .and_then(|tab| tab.path.as_deref())
            .and_then(files::image_info)
            .is_some();
        let code_doc = self
            .active_tab()
            .map(|tab| {
                matches!(
                    tab.kind,
                    "code" | "text" | "binary" | "pdf" | "epub" | "cbz"
                )
            })
            .unwrap_or(false);
        backend::window_set_mode_visible(self.win, !code_doc || image_doc);
        self.update_title();
        self.sync_shell_ui();
    }

    fn busy(&self) -> bool {
        self.saving
            || self.closing
            || !self.path_callbacks.is_empty()
            || !self.confirm_callbacks.is_empty()
    }

    /// Push window-chrome state (tabs, active document, view mode, theme) to the
    /// page. The header, tabs and window controls are drawn by the shared web
    /// UI on both desktop platforms so the document can scroll under the
    /// translucent header.
    fn sync_shell_ui(&mut self) {
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        {
            // The workspace sidebar carries open documents; the hidden legacy
            // tab strip must stay empty.
            let tabs: Vec<Value> = Vec::new();
            let (has_doc, has_path, dirty, kind) = match self.active_tab() {
                Some(tab) => (tab.has_doc, tab.path.is_some(), tab.dirty, tab.kind),
                None => (false, false, false, "markdown"),
            };
            let image = self
                .active_tab()
                .and_then(|tab| tab.path.as_deref())
                .and_then(files::image_info)
                .is_some();
            let payload = json!({
                "tabs": tabs,
                "active": 0,
                "mode": self.mode,
                "theme": self.theme,
                "hasDoc": has_doc,
                "hasPath": has_path,
                "dirty": dirty,
                "kind": kind,
                "image": image,
                "inset": self.top_inset(),
                "maximized": backend::window_is_maximized(self.win),
            });
            let ids: Vec<u64> = vec![self.active];
            for id in ids {
                if id != 0 {
                    self.js_call(id, "setUiState", Some(payload.clone()));
                }
            }
            let can_save = has_doc && kind != "binary";
            self.js_call_sidebar(
                "setSidebarState",
                Some(json!({"hasDoc": has_doc, "canSave": can_save})),
            );
        }
    }

    fn is_welcome_tab(tab: &Tab) -> bool {
        !tab.has_doc && tab.path.is_none() && tab.draft_path.is_none()
    }

    fn is_document_tab(tab: &Tab) -> bool {
        !Self::is_welcome_tab(tab)
    }

    fn ensure_welcome_tab(&mut self) -> u64 {
        if let Some(id) = self
            .tabs
            .iter()
            .find(|tab| Self::is_welcome_tab(tab))
            .map(|tab| tab.id)
        {
            return id;
        }
        self.add_tab(None, false, false)
    }

    fn close_tab_by_id(&mut self, id: u64) {
        let Some(tab) = self.tab(id) else {
            return;
        };
        if Self::is_welcome_tab(tab) {
            // Closing a document is not the same as closing the window. With
            // no documents left the window stays on the welcome screen.
            if self.tabs.len() <= 1 {
                self.request_close();
            }
            return;
        }
        if self.busy() {
            return;
        }
        let other_documents = self
            .tabs
            .iter()
            .filter(|tab| tab.id != id && Self::is_document_tab(tab))
            .count();
        if other_documents == 0 {
            self.ensure_welcome_tab();
        }
        let dirty = self.tab(id).map(|tab| tab.dirty).unwrap_or(false);
        if !dirty {
            self.remove_tab(id);
            return;
        }

        let name = self.tab(id).map(Self::tab_name).unwrap_or_default();
        let request = self.new_request();
        self.confirm_callbacks.insert(
            request,
            Box::new(move |app, answer| match answer {
                Confirm::Accept => app.request_save_tab(
                    id,
                    false,
                    Some(Box::new(move |app, saved| {
                        if saved {
                            app.remove_tab(id);
                        }
                    })),
                ),
                Confirm::Reject => app.remove_tab(id),
                Confirm::Cancel => {}
            }),
        );
        backend::dialog_confirm(
            self.win,
            request,
            &i18n::tr("Save changes to “{name}”?").replace("{name}", &name),
            i18n::tr("Your changes will be lost if you don’t save them before closing this tab."),
            i18n::tr("Save"),
            i18n::tr("Discard Changes"),
            i18n::tr("Cancel"),
        );
    }

    fn remove_tab(&mut self, id: u64) {
        if self.tabs.len() <= 1 {
            return;
        }
        let Some(index) = self.tabs.iter().position(|tab| tab.id == id) else {
            return;
        };
        if let Some(draft) = self.tabs.get(index).and_then(|tab| tab.draft_path.clone()) {
            if files::is_draft_path(&draft) {
                let _ = std::fs::remove_file(&draft);
            }
        }
        self.unwatch_tab(id);
        self.tabs.remove(index);
        if self.active == id {
            let next = index
                .saturating_sub(1)
                .min(self.tabs.len().saturating_sub(1));
            let next = self.tabs.get(next).map(|tab| tab.id).unwrap_or(0);
            self.active = 0;
            self.select_tab(next);
        }
        self.update_tab_bar();
        self.update_title();
        self.update_chrome();
        self.sync_project_tabs();
        self.save_session();
    }

    // ------------------------------------------------------------------
    // Documents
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
            "savedText": tab.saved_text,
            "dirty": tab.dirty,
            "preserve": preserve,
            "kind": kind,
            "language": tab.language,
            "encoding": tab.encoding,
            "projectRoot": project_root.map(|path| path.to_string_lossy().into_owned()),
            "image": tab.path.as_deref().and_then(files::image_payload),
        })
    }

    fn send_document(&mut self, id: u64, text: &str, preserve: bool) {
        let root = self
            .tab(id)
            .and_then(|tab| tab.path.as_deref())
            .and_then(|path| self.root_for_path(path))
            .map(Path::to_path_buf);
        let payload = match self.tab(id) {
            Some(tab) => Self::document_payload(tab, text, preserve, root.as_deref()),
            None => return,
        };
        self.js_call(id, "loadDocument", Some(payload));
        self.send_companion(id);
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

    fn send_companion(&mut self, id: u64) {
        let payload = self
            .tab(id)
            .and_then(|tab| tab.companion.as_ref())
            .map(Self::companion_payload);
        match payload {
            Some(payload) => self.js_call(id, "companionLoaded", Some(payload)),
            None => self.js_call(id, "companionClosed", None),
        }
    }

    fn load_companion(&mut self, id: u64, path: PathBuf) {
        let path = files::normalize_path(&path.to_string_lossy());
        let Some(tab) = self.tab(id) else {
            return;
        };
        if tab.kind != "html" {
            return;
        }
        if !path.is_file() {
            self.toast_tab(id, &format!("File not found: {}", path.display()), "error");
            return;
        }
        let (raw, encoding) = match files::read_text_with_encoding(&path) {
            Ok(value) => value,
            Err(error) => {
                self.toast_tab(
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
        let companion = Companion {
            path,
            kind,
            language,
            encoding: encoding.to_string(),
            eol,
            text,
        };
        if let Some(tab) = self.tab_mut(id) {
            tab.companion = Some(companion);
        }
        self.send_companion(id);
    }

    fn ask_open_companion(&mut self) {
        let id = self.active;
        let Some(tab) = self.tab(id) else {
            return;
        };
        if tab.kind != "html" || self.busy() {
            return;
        }
        let dir = tab
            .companion
            .as_ref()
            .and_then(|companion| companion.path.parent())
            .or_else(|| tab.path.as_ref().and_then(|path| path.parent()))
            .map(|path| path.to_string_lossy().into_owned());
        let request = self.new_request();
        self.path_callbacks.insert(
            request,
            Box::new(move |app, chosen| {
                if let Some(path) = chosen {
                    app.load_companion(id, path);
                }
            }),
        );
        backend::dialog_open(self.win, request, dir.as_deref());
    }

    fn save_companion(&mut self, id: u64, payload: &Value) {
        let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
        let text = payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let info = self.tab(id).and_then(|tab| {
            tab.companion.as_ref().map(|companion| {
                (
                    companion.path.clone(),
                    companion.encoding.clone(),
                    companion.eol.clone(),
                )
            })
        });
        let Some((path, encoding, eol)) = info else {
            self.js_call(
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
                if let Some(companion) = self.tab_mut(id).and_then(|tab| tab.companion.as_mut()) {
                    companion.text = text;
                }
                self.js_call(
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
                self.js_call(
                    id,
                    "companionSaved",
                    Some(json!({
                        "request": request,
                        "ok": false,
                        "error": message,
                    })),
                );
                self.toast_tab(
                    id,
                    &format!("Could not save the second file: {error}"),
                    "error",
                );
            }
        }
    }

    fn close_companion(&mut self, id: u64) {
        if let Some(tab) = self.tab_mut(id) {
            tab.companion = None;
        }
        self.js_call(id, "companionClosed", None);
    }

    fn send_binary(&mut self, id: u64, request: u64, offset: u64, length: u64, initial: bool) {
        let project_root = self
            .project
            .as_deref()
            .map(|root| root.to_string_lossy().into_owned());
        let (path, name, base, mut cache) = match self.tab_mut(id) {
            Some(tab) => {
                let Some(path) = tab.path.clone() else {
                    return;
                };
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "Binary".to_string());
                let base = files::dir_uri(&path);
                (path, name, base, tab.hex_cache.take())
            }
            None => return,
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
                if let Some(tab) = self.tab_mut(id) {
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
                if let Some(tab) = self.tab_mut(id) {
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
        self.js_call(
            id,
            if initial { "loadDocument" } else { "hexData" },
            Some(payload),
        );
        if initial {
            self.send_companion(id);
        }
    }

    fn apply_binary_edit(&mut self, id: u64, request: u64, offset: u64, data: &[u8]) {
        let (path, mut cache, window_offset, window_length) = match self.tab_mut(id) {
            Some(tab) => {
                let Some(path) = tab.path.clone() else {
                    return;
                };
                let length = if tab.hex_length > 0 {
                    tab.hex_length
                } else {
                    crate::hexview::window_bytes()
                };
                (path, tab.hex_cache.take(), tab.hex_offset, length)
            }
            None => return,
        };
        match crate::hexview::apply_edit(&mut cache, &path, offset, data) {
            Ok(()) => {
                let signature = files::file_signature(&path);
                if let Some(tab) = self.tab_mut(id) {
                    tab.hex_cache = cache;
                    tab.external_seen = signature;
                    tab.hex_offset = window_offset;
                    tab.hex_length = window_length;
                }
                self.send_binary(id, request, window_offset, window_length, false);
            }
            Err(error) => {
                if let Some(tab) = self.tab_mut(id) {
                    tab.hex_cache = cache;
                }
                self.js_call(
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

    pub fn open_uri(&mut self, uri: &str) {
        match files::uri_to_path(uri) {
            Some(path) => {
                if path.is_dir() {
                    self.add_folder_root(path);
                } else {
                    self.capture_active_text(Box::new(move |app| {
                        app.open_project_file_mode(path, false);
                    }));
                }
            }
            None => {
                if uri.contains("://") || uri.starts_with("mailto:") {
                    self.open_external(uri);
                }
            }
        }
    }

    pub fn open_path(&mut self, path: PathBuf) {
        if path.is_dir() {
            self.add_folder_root(path);
            return;
        }
        self.open_path_mode(path, false);
    }

    /// Open action / Ctrl+O: with a single open file, replace that file in
    /// place instead of creating a second tab. Multiple tabs keep the normal
    /// new-tab behaviour.
    pub fn open_path_replacing_single(&mut self, path: PathBuf) {
        if path.is_dir() {
            self.add_folder_root(path);
            return;
        }
        self.open_path_mode(path, true);
    }

    fn open_path_mode(&mut self, path: PathBuf, reuse_single: bool) {
        self.capture_active_text(Box::new(move |app| {
            if reuse_single {
                app.open_project_path_replacing_single(path);
            } else {
                app.open_project_file_mode(path, false);
            }
        }));
    }

    /// Open a file from the project sidebar. `preview` reuses the single
    /// preview tab; double-clicks pass `false` for a persistent tab.
    pub fn open_project_file_mode(&mut self, path: PathBuf, preview: bool) {
        self.open_project_file_mode_with(path, preview, false);
    }

    pub fn open_project_path_replacing_single(&mut self, path: PathBuf) {
        self.open_project_file_mode_with(path, false, true);
    }

    fn open_project_file_mode_with(&mut self, path: PathBuf, preview: bool, reuse_single: bool) {
        let path = files::normalize_path(&path.to_string_lossy());
        if !path.is_file() {
            self.toast(&format!("File not found: {}", path.display()), "error");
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
        self.open_project_file(path, kind, preview, reuse_single);
    }

    fn open_project_file(
        &mut self,
        path: PathBuf,
        kind: files::OpenKind,
        preview: bool,
        reuse_single: bool,
    ) {
        if self.busy() {
            return;
        }

        let existing = self
            .tabs
            .iter()
            .find(|tab| tab.path.as_deref() == Some(path.as_path()))
            .map(|tab| tab.id);
        if let Some(id) = existing {
            self.select_tab(id);
            if !preview {
                if let Some(tab) = self.tab_mut(id) {
                    tab.preview = false;
                }
                self.sync_project_tabs();
            }
            return;
        }

        if reuse_single
            && self.tabs.len() == 1
            && !self.tabs[0].pinned
            && (self.tabs[0].has_doc || self.tabs[0].path.is_some())
        {
            let id = self.tabs[0].id;
            if !preview {
                if let Some(tab) = self.tab_mut(id) {
                    tab.preview = false;
                }
                self.sync_project_tabs();
            }
            self.assign_document_or_prompt(id, path, kind);
            return;
        }

        let pending = match kind {
            files::OpenKind::Auto => PendingDoc::Path(path.clone()),
            files::OpenKind::Code => PendingDoc::CodePath(path.clone()),
            files::OpenKind::Binary => PendingDoc::BinaryPath(path.clone()),
        };

        if preview {
            if let Some(id) = self.tabs.iter().find(|tab| tab.preview).map(|tab| tab.id) {
                let inherited_mode = self
                    .active_tab()
                    .map(|tab| tab.mode.clone())
                    .unwrap_or_else(|| self.mode.clone());
                if let Some(tab) = self.tab_mut(id) {
                    tab.mode = inherited_mode;
                }
                self.select_tab(id);
                self.assign_document_or_prompt(id, path, kind);
                return;
            }
            self.add_tab(Some(pending), true, true);
        } else {
            self.add_tab(Some(pending), true, false);
        }
    }

    fn assign_document_or_prompt(&mut self, id: u64, path: PathBuf, kind: files::OpenKind) {
        let dirty = self.tab(id).map(|tab| tab.dirty).unwrap_or(false);
        if !dirty {
            self.assign_path_kind(id, path, kind);
            return;
        }
        let name = self
            .tab(id)
            .map(Self::tab_name)
            .unwrap_or_else(|| "Untitled".to_string());
        let request = self.new_request();
        self.confirm_callbacks.insert(
            request,
            Box::new(move |app, answer| match answer {
                Confirm::Accept => app.request_save_tab(
                    id,
                    false,
                    Some(Box::new(move |app, saved| {
                        if saved {
                            app.assign_path_kind(id, path.clone(), kind);
                        }
                    })),
                ),
                Confirm::Reject => app.assign_path_kind(id, path.clone(), kind),
                Confirm::Cancel => {}
            }),
        );
        backend::dialog_confirm(
            self.win,
            request,
            &i18n::tr("Save changes to “{name}” before opening another file?")
                .replace("{name}", &name),
            i18n::tr(
                "Your changes will be lost if you don’t save them before opening another file.",
            ),
            i18n::tr("Save"),
            i18n::tr("Discard Changes"),
            i18n::tr("Cancel"),
        );
    }

    fn new_document(&mut self, kind: &'static str) {
        if self.busy() {
            return;
        }
        self.capture_active_text(Box::new(move |app| app.new_document_now(kind)));
    }

    fn new_document_now(&mut self, kind: &'static str) {
        self.add_tab(Some(PendingDoc::Empty(kind)), true, false);
    }

    fn prompt_new_document(&mut self) {
        if self.busy() {
            return;
        }
        let ready = self.active_tab().map(|tab| tab.ready).unwrap_or(false);
        if ready {
            self.js_call_active("newDocumentPrompt", None);
        } else {
            // The page cannot show the chooser yet; create the default kind.
            self.new_document("markdown");
        }
    }

    /// Change the type of an unsaved document from the status bar. Only the
    /// document with a draft (no real path yet) can change type; once a file
    /// is saved its extension determines the type.
    fn set_untitled_kind(&mut self, id: u64, kind: &'static str) {
        let changed = match self.tab_mut(id) {
            Some(tab) if tab.has_doc && tab.path.is_none() && tab.kind != kind => {
                tab.kind = kind;
                tab.untitled_kind = kind;
                tab.language = "text";
                true
            }
            _ => false,
        };
        if !changed {
            return;
        }
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.save_session();
        if self.active != id {
            return;
        }
        self.js_call(
            id,
            "kindChanged",
            Some(json!({
                "kind": kind,
                "name": files::default_untitled_name(kind),
                "language": "text",
            })),
        );
    }

    fn restore_session(&mut self) {
        let restored = session::load();
        self.restore_workspace(restored);
    }

    fn restore_workspace(&mut self, restored: session::Session) {
        self.sidebar_open = restored.sidebar_open;
        if self.native_sidebar {
            backend::sidebar_set_open(self.win, self.sidebar_open, false);
        }
        if !restored.roots.is_empty() {
            self.roots = restored.roots.clone();
            self.project = self.roots.first().cloned();
        }
        if restored.paths.is_empty() {
            return;
        }
        for (index, path) in restored.paths.iter().enumerate() {
            let restored_mode = restored
                .modes
                .get(index)
                .and_then(|mode| mode.as_deref())
                .filter(|mode| matches!(*mode, "edit" | "split" | "preview"))
                .map(str::to_string);
            if files::is_draft_path(path) {
                let id = self.add_tab(Some(PendingDoc::DraftPath(path.clone())), true, false);
                let kind = restored
                    .kinds
                    .get(index)
                    .and_then(|kind| kind.as_deref())
                    .map(|kind| files::document_kind_from_wire(Some(kind)))
                    .unwrap_or_else(|| files::document_kind(Some(path)));
                if let Some(tab) = self.tab_mut(id) {
                    tab.kind = kind;
                    tab.untitled_kind = kind;
                    if let Some(mode) = restored_mode {
                        tab.mode = mode;
                    }
                }
            } else {
                self.open_path(path.clone());
                if let Some(mode) = restored_mode {
                    if let Some(tab) = self
                        .tabs
                        .iter_mut()
                        .find(|tab| tab.path.as_deref() == Some(path.as_path()))
                    {
                        tab.mode = mode;
                    }
                }
            }
        }
        let active_path = restored.paths.get(restored.active).cloned();
        let active_id = active_path
            .as_deref()
            .and_then(|path| {
                self.tabs
                    .iter()
                    .find(|tab| {
                        tab.path.as_deref() == Some(path) || tab.draft_path.as_deref() == Some(path)
                    })
                    .map(|tab| tab.id)
            })
            .or_else(|| {
                self.tabs
                    .iter()
                    .find(|tab| tab.has_doc)
                    .map(|tab| tab.id)
            })
            .or_else(|| self.tabs.first().map(|tab| tab.id));
        if let Some(id) = active_id {
            if let Some(mode) = self.tab(id).map(|tab| tab.mode.clone()) {
                self.mode = mode.clone();
                backend::window_sync_mode(self.win, &mode);
            }
            self.select_tab(id);
        }
    }

    fn workspace_session(&self) -> session::Session {
        let active_position = self
            .tabs
            .iter()
            .position(|tab| tab.id == self.active)
            .unwrap_or(0);
        let active = self
            .tabs
            .iter()
            .take(active_position.saturating_add(1))
            .filter(|tab| tab.path.is_some() || tab.draft_path.is_some())
            .count()
            .saturating_sub(1);
        let paths = self
            .tabs
            .iter()
            .filter_map(|tab| tab.path.clone().or_else(|| tab.draft_path.clone()))
            .collect::<Vec<_>>();
        let pinned = self
            .tabs
            .iter()
            .filter(|tab| tab.path.is_some() || tab.draft_path.is_some())
            .map(|tab| tab.pinned)
            .collect::<Vec<_>>();
        let kinds = self
            .tabs
            .iter()
            .filter(|tab| tab.path.is_some() || tab.draft_path.is_some())
            .map(|tab| {
                if tab.path.is_none() && tab.draft_path.is_some() {
                    Some(tab.untitled_kind.to_string())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        let modes = self
            .tabs
            .iter()
            .filter(|tab| tab.path.is_some() || tab.draft_path.is_some())
            .map(|tab| Some(tab.mode.clone()))
            .collect::<Vec<_>>();
        session::Session {
            paths,
            active,
            roots: self.roots.clone(),
            pinned,
            kinds,
            modes,
            frame: backend::window_frame(self.win),
            sidebar_open: self.sidebar_open,
        }
    }

    fn save_session(&self) {
        if !self.session_ready {
            return;
        }
        update_window_session(self.win, self.workspace_session());
    }

    fn assign_path_kind(&mut self, id: u64, path: PathBuf, kind: files::OpenKind) {
        let ready = match self.tab_mut(id) {
            Some(tab) => {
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
                tab.ready
            }
            None => return,
        };
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        if self.active != id {
            if let Some(tab) = self.tab_mut(id) {
                tab.pending = Some(match kind {
                    files::OpenKind::Auto => PendingDoc::Path(path),
                    files::OpenKind::Code => PendingDoc::CodePath(path),
                    files::OpenKind::Binary => PendingDoc::BinaryPath(path),
                });
            }
            return;
        }
        if ready {
            self.load_path(id, &path);
        }
        self.save_session();
    }

    fn read_normalized(path: &Path) -> std::io::Result<(String, String, bool)> {
        let (raw, replaced) = files::read_text(path)?;
        let (text, eol) = files::normalize_newlines(&raw);
        Ok((text, eol, replaced))
    }

    fn read_document(path: &Path, kind: &str) -> std::io::Result<(String, String, bool, String)> {
        if kind == "code" || kind == "text" {
            let (raw, encoding) = files::read_text_with_encoding(path)?;
            let (text, eol) = files::normalize_newlines(&raw);
            Ok((text, eol, false, encoding.to_string()))
        } else {
            let (text, eol, replaced) = Self::read_normalized(path)?;
            Ok((text, eol, replaced, "utf-8".to_string()))
        }
    }

    fn load_path(&mut self, id: u64, path: &Path) {
        let kind = self.tab(id).map(|tab| tab.kind).unwrap_or("markdown");
        if kind == "binary" {
            {
                let Some(tab) = self.tab_mut(id) else {
                    return;
                };
                tab.path = Some(path.to_path_buf());
                tab.text.clear();
                tab.saved_text.clear();
                tab.eol = "\n".to_string();
                tab.encoding = "utf-8".to_string();
                tab.dirty = false;
                tab.has_doc = true;
                tab.pending = None;
                tab.missing_notified = false;
                tab.external_seen = files::file_signature(path);
                tab.hex_cache = None;
                tab.companion = None;
                tab.hex_offset = 0;
                tab.hex_length = crate::hexview::window_bytes();
            }
            self.update_tab_label(id);
            if self.active == id {
                self.update_chrome();
            }
            self.watch_tab(id, Some(path));
            self.send_binary(id, 0, 0, crate::hexview::window_bytes(), true);
            recents::add(path);
            return;
        }
        if matches!(kind, "pdf" | "epub" | "cbz") {
            {
                let Some(tab) = self.tab_mut(id) else {
                    return;
                };
                tab.path = Some(path.to_path_buf());
                tab.text.clear();
                tab.saved_text.clear();
                tab.eol = "\n".to_string();
                tab.encoding = "utf-8".to_string();
                tab.dirty = false;
                tab.has_doc = true;
                tab.pending = None;
                tab.missing_notified = false;
                tab.external_seen = files::file_signature(path);
                tab.hex_cache = None;
                tab.companion = None;
            }
            self.update_tab_label(id);
            if self.active == id {
                self.update_chrome();
            }
            self.watch_tab(id, Some(path));
            self.send_document(id, "", false);
            recents::add(path);
            return;
        }
        let (text, eol, replaced, encoding) = match Self::read_document(path, kind) {
            Ok(value) => value,
            Err(error) => {
                self.toast_tab(id, &format!("Could not open file: {error}"), "error");
                self.js_call(id, "showWelcome", None);
                return;
            }
        };

        {
            let Some(tab) = self.tab_mut(id) else {
                return;
            };
            tab.path = Some(path.to_path_buf());
            tab.eol = eol;
            tab.encoding = encoding;
            tab.text = text.clone();
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.missing_notified = false;
            tab.external_seen = None;
        }
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.watch_tab(id, Some(path));
        self.send_document(id, &text, false);
        if kind != "code" {
            recents::add(path);
        }
        if replaced {
            self.toast_tab(
                id,
                "This file is not valid UTF-8; replacement characters were used",
                "error",
            );
        }
    }

    /// Reopen a binary tab as plain text. This is deliberately one-way: the
    /// text view has no control to fall back to the hex view.
    fn open_binary_as_text(&mut self, id: u64) {
        let path = match self.tab(id) {
            Some(tab) if tab.kind == "binary" => tab.path.clone(),
            _ => None,
        };
        let Some(path) = path else {
            return;
        };
        let (text, eol, encoding) = match Self::read_document(&path, "code") {
            Ok((text, eol, _replaced, encoding)) => (text, eol, encoding),
            Err(error) => {
                self.toast_tab(id, &format!("Could not open file: {error}"), "error");
                return;
            }
        };
        let Some(tab) = self.tab_mut(id) else {
            return;
        };
        tab.kind = "code";
        tab.language = files::language_for(&path);
        tab.encoding = encoding;
        tab.eol = eol;
        tab.text = text.clone();
        tab.saved_text = text.clone();
        tab.dirty = false;
        tab.has_doc = true;
        tab.pending = None;
        tab.hex_cache = None;
        tab.companion = None;
        tab.external_seen = None;
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.send_document(id, &text, false);
    }

    fn load_draft_path(&mut self, id: u64, path: &Path) {
        // Draft files have no extension, so their kind comes from the tab
        // (restored from the session) rather than from the file name.
        let kind = self
            .tab(id)
            .map(|tab| tab.untitled_kind)
            .unwrap_or_else(|| files::document_kind(Some(path)));
        let (text, eol, encoding) = match Self::read_document(path, kind) {
            Ok((text, eol, _replaced, encoding)) => (text, eol, encoding),
            Err(_) => {
                self.load_empty(id);
                return;
            }
        };
        {
            let Some(tab) = self.tab_mut(id) else {
                return;
            };
            tab.path = None;
            tab.draft_path = Some(path.to_path_buf());
            tab.untitled_kind = kind;
            tab.kind = kind;
            tab.language = "text";
            tab.encoding = encoding;
            tab.eol = eol;
            tab.text = text.clone();
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.missing_notified = false;
            tab.external_seen = None;
            tab.companion = None;
        }
        self.unwatch_tab(id);
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.send_document(id, &text, false);
    }

    fn load_empty(&mut self, id: u64) {
        {
            let Some(tab) = self.tab_mut(id) else {
                return;
            };
            tab.path = None;
            tab.text.clear();
            tab.saved_text.clear();
            tab.eol = "\n".to_string();
            tab.dirty = false;
            tab.has_doc = true;
            tab.pending = None;
            tab.missing_notified = false;
            tab.external_seen = None;
            tab.companion = None;
        }
        self.unwatch_tab(id);
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.send_document(id, "", false);
    }

    pub fn on_tab_ready(&mut self, win: u64, id: u64) {
        if win != self.win {
            return;
        }
        if self.native_sidebar && id == self.sidebar_view_id {
            self.sidebar_ready = true;
            self.send_init_sidebar();
            return;
        }
        if id != self.view_id {
            return;
        }
        self.view_ready = true;
        for tab in &mut self.tabs {
            tab.ready = true;
        }
        let active = self.active;
        if active == 0 {
            return;
        }
        if self.debug {
            eprintln!("mdview: workspace view ready");
        }
        self.send_init_tab(active);
        self.sync_project_tabs();
        self.activate_project_tab(active, None);
        backend::tab_focus(self.win, self.view_id);
    }

    pub fn on_tab_failed(&mut self, win: u64, id: u64, message: &str) {
        if win != self.win {
            return;
        }
        if id != self.view_id && !(self.native_sidebar && id == self.sidebar_view_id) {
            return;
        }
        if self.debug {
            eprintln!("mdview: tab {id} failed: {message}");
        }
        self.show_error(i18n::tr("The interface could not be loaded"), message);
    }

    // ------------------------------------------------------------------
    // Saving
    // ------------------------------------------------------------------
    fn request_save(&mut self, save_as: bool, then: Then) {
        if self.active == 0 {
            self.finish_save(false, then);
            return;
        }
        if !save_as
            && self
                .active_tab()
                .map(|tab| tab.companion_focused && tab.companion.is_some())
                .unwrap_or(false)
        {
            self.js_call_active("saveCompanionNow", None);
            self.finish_save(true, then);
            return;
        }
        let id = self.active;
        self.request_save_tab(id, save_as, then);
    }

    fn request_save_tab(&mut self, id: u64, save_as: bool, then: Then) {
        self.save_tab(id, save_as, false, then);
    }

    fn save_tab(&mut self, id: u64, save_as: bool, autosave: bool, then: Then) {
        let Some(tab) = self.tab(id) else {
            self.finish_save(false, then);
            return;
        };
        if !tab.ready || !tab.has_doc {
            self.finish_save(false, then);
            return;
        }
        if matches!(tab.kind, "binary" | "pdf" | "epub" | "cbz") {
            self.finish_save(false, then);
            return;
        }
        if self.saving || !self.path_callbacks.is_empty() {
            return;
        }
        self.saving = true;

        if id != self.active {
            let text = self.tab(id).map(|tab| tab.text.clone()).unwrap_or_default();
            self.save_text(id, text, 0, save_as, autosave, then);
            return;
        }

        self.eval_js(
            id,
            "window.mdtool.getContent(true)",
            Box::new(move |app, raw| {
                let parsed = raw
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|value| {
                        let text = value.get("text")?.as_str()?.to_string();
                        let rev = value.get("rev").and_then(Value::as_i64).unwrap_or(0);
                        Some((text, rev))
                    });
                let Some((text, rev)) = parsed else {
                    app.finish_save(false, then);
                    app.toast("Could not read the editor content", "error");
                    return;
                };
                if let Some(tab) = app.tab_mut(id) {
                    tab.text = text.clone();
                }
                app.save_text(id, text, rev, save_as, autosave, then);
            }),
        );
    }

    fn save_text(
        &mut self,
        id: u64,
        text: String,
        rev: i64,
        save_as: bool,
        autosave: bool,
        then: Then,
    ) {
        let path = self.tab(id).and_then(|tab| tab.path.clone());
        if autosave {
            // Autosave never opens a save panel and never prompts; untitled
            // documents are backed up to their temporary draft file instead.
            match path {
                Some(path) => self.write_and_finish(id, &path, &text, rev, true, then),
                None => {
                    if let Some(draft) = self.tab(id).and_then(|tab| tab.draft_path.clone()) {
                        self.write_draft(id, &draft, &text, rev, then);
                    } else {
                        self.finish_save(false, then);
                    }
                }
            }
        } else if save_as || path.is_none() {
            self.ask_save_path(id, text, rev, false, then);
        } else if let Some(path) = path {
            self.write_and_finish(id, &path, &text, rev, false, then);
        }
    }

    fn autosave_tab(&mut self, id: u64) {
        let (ready, has_doc, dirty, has_path, blocked) = match self.tab(id) {
            Some(tab) => (
                tab.ready,
                tab.has_doc,
                tab.dirty,
                tab.path.is_some() || tab.draft_path.is_some(),
                // Never silently overwrite a file that changed on disk or was
                // removed underneath us; leave those decisions to the user.
                tab.external_seen.is_some() || tab.missing_notified,
            ),
            None => return,
        };
        if !ready || !has_doc || !dirty || !has_path || blocked {
            return;
        }
        if self.saving || !self.path_callbacks.is_empty() {
            return;
        }
        self.save_tab(id, false, true, None);
    }

    fn write_draft(&mut self, id: u64, path: &Path, text: &str, rev: i64, then: Then) {
        if let Err(error) = files::write_text(path, text) {
            self.finish_save(false, then);
            self.toast_tab(
                id,
                &format!("Could not save the temporary draft: {error}"),
                "error",
            );
            return;
        }
        let updated = match self.tab_mut(id) {
            Some(tab) => {
                tab.text = text.to_string();
                tab.saved_text = text.to_string();
                tab.dirty = false;
                tab.has_doc = true;
                tab.draft_path = Some(path.to_path_buf());
                true
            }
            None => false,
        };
        if !updated {
            self.finish_save(false, then);
            return;
        }
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        let (kind, language, encoding) = self
            .tab(id)
            .map(|tab| (tab.kind, tab.language, tab.encoding.clone()))
            .unwrap_or(("markdown", "text", "utf-8".to_string()));
        self.js_call(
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
        self.finish_save(true, then);
    }

    fn ask_save_path(&mut self, id: u64, text: String, rev: i64, autosave: bool, then: Then) {
        let Some(tab) = self.tab(id) else {
            self.finish_save(false, then);
            return;
        };
        let current = tab.path.clone();
        let untitled_kind = tab.untitled_kind;
        let dir = current
            .as_ref()
            .and_then(|path| path.parent())
            .map(Path::to_path_buf)
            .or_else(default_directory);
        let dir_text = dir.map(|path| path.to_string_lossy().into_owned());
        let name = current
            .as_ref()
            .and_then(|path| path.file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| files::default_untitled_name(untitled_kind).to_string());
        let extension = current
            .as_ref()
            .and_then(|path| path.extension())
            .map(|ext| ext.to_string_lossy().into_owned())
            .unwrap_or_else(|| files::default_extension(untitled_kind).to_string());
        let chosen_extension = extension.clone();

        let request = self.new_request();
        self.path_callbacks.insert(
            request,
            Box::new(move |app, chosen| match chosen {
                None => app.finish_save(false, then),
                Some(mut path) => {
                    if path.extension().is_none() && !chosen_extension.is_empty() {
                        path.set_extension(&chosen_extension);
                    }
                    app.write_and_finish(id, &path, &text, rev, autosave, then);
                }
            }),
        );
        backend::dialog_save(
            self.win,
            request,
            dir_text.as_deref(),
            &name,
            &extension,
            i18n::tr("Save File"),
        );
    }

    fn write_and_finish(
        &mut self,
        id: u64,
        path: &Path,
        text: &str,
        rev: i64,
        autosave: bool,
        then: Then,
    ) {
        let (eol, encoding, kind) = self
            .tab(id)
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
            self.finish_save(false, then);
            self.show_error(i18n::tr("Could not save the file"), &error.to_string());
            return;
        }

        let old_draft = self.tab(id).and_then(|tab| tab.draft_path.clone());
        // A new document saved for the first time takes its type from the
        // chosen file name, so “Save As” with notes.csv switches a Markdown
        // draft to CSV and the status bar follows.
        let was_untitled = self.tab(id).map(|tab| tab.path.is_none()).unwrap_or(false);
        let saved_kind = if was_untitled {
            files::document_kind(Some(path))
        } else {
            kind
        };
        let updated = match self.tab_mut(id) {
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
                tab.text = text.to_string();
                tab.saved_text = text.to_string();
                tab.dirty = false;
                tab.has_doc = true;
                tab.missing_notified = false;
                tab.external_seen = None;
                true
            }
            None => false,
        };
        if !updated {
            self.finish_save(false, then);
            return;
        }

        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.watch_tab(id, Some(path));
        if !autosave {
            recents::add(path);
            self.save_session();
        }

        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let (saved_kind, language, encoding, draft_path) = self
            .tab(id)
            .map(|tab| {
                (
                    tab.kind,
                    tab.language,
                    tab.encoding.clone(),
                    tab.draft_path.clone(),
                )
            })
            .unwrap_or(("markdown", "text", "utf-8".to_string(), None));
        if id == self.active {
            self.js_call(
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
        }
        if !autosave && (false || id == self.active) {
            self.toast_tab(id, &format!("Saved {name}"), "success");
        }
        self.finish_save(true, then);
    }

    fn finish_save(&mut self, ok: bool, then: Then) {
        self.saving = false;
        if let Some(then) = then {
            then(self, ok);
        }
    }

    // ------------------------------------------------------------------
    // Reload and external changes
    // ------------------------------------------------------------------
    fn reload_tab(&mut self, id: u64, confirm: bool) {
        let Some(tab) = self.tab(id) else {
            return;
        };
        let Some(path) = tab.path.clone() else {
            return;
        };
        if !tab.ready || self.busy() {
            return;
        }

        if confirm && tab.dirty {
            let name = Self::tab_name(tab);
            let request = self.new_request();
            self.confirm_callbacks.insert(
                request,
                Box::new(move |app, answer| match answer {
                    Confirm::Accept => app.request_save_tab(
                        id,
                        false,
                        Some(Box::new(move |app, saved| {
                            if saved {
                                app.reload_tab_now(id, &path);
                            }
                        })),
                    ),
                    Confirm::Reject => app.reload_tab_now(id, &path),
                    Confirm::Cancel => {}
                }),
            );
            backend::dialog_confirm(
                self.win,
                request,
                &i18n::tr("Save changes to “{name}” before reloading from disk?")
                    .replace("{name}", &name),
                i18n::tr(
                    "Your changes will be lost if you don’t save them before reloading from disk.",
                ),
                i18n::tr("Save"),
                i18n::tr("Discard Changes"),
                i18n::tr("Cancel"),
            );
        } else {
            self.reload_tab_now(id, &path);
        }
    }

    fn reload_tab_now(&mut self, id: u64, path: &Path) {
        let (kind, offset, length) = self
            .tab(id)
            .map(|tab| (tab.kind, tab.hex_offset, tab.hex_length))
            .unwrap_or(("markdown", 0, crate::hexview::window_bytes()));
        if kind == "binary" {
            if let Some(tab) = self.tab_mut(id) {
                tab.external_seen = files::file_signature(path);
                tab.hex_cache = None;
            }
            self.send_binary(id, 0, offset, length, true);
            self.watch_tab(id, Some(path));
            self.toast_tab(id, "Reloaded from disk", "");
            return;
        }
        if matches!(kind, "pdf" | "epub" | "cbz") {
            if let Some(tab) = self.tab_mut(id) {
                tab.external_seen = files::file_signature(path);
            }
            self.send_document(id, "", true);
            self.watch_tab(id, Some(path));
            self.toast_tab(id, "Reloaded from disk", "");
            return;
        }
        let (text, eol, replaced, encoding) = match Self::read_document(path, kind) {
            Ok(value) => value,
            Err(error) => {
                self.toast_tab(id, &format!("Could not reload file: {error}"), "error");
                return;
            }
        };
        {
            let Some(tab) = self.tab_mut(id) else {
                return;
            };
            tab.eol = eol;
            tab.encoding = encoding;
            tab.text = text.clone();
            tab.saved_text = text.clone();
            tab.dirty = false;
            tab.has_doc = true;
            tab.missing_notified = false;
            tab.external_seen = None;
        }
        self.update_tab_label(id);
        if self.active == id {
            self.update_chrome();
        }
        self.send_document(id, &text, true);
        self.watch_tab(id, Some(path));
        self.toast_tab(id, "Reloaded from disk", "");
        if replaced {
            self.toast_tab(
                id,
                "The file is not valid UTF-8; replacement characters were used",
                "error",
            );
        }
    }

    fn watch_tab(&mut self, _id: u64, path: Option<&Path>) {
        let view = self.view_id;
        match path {
            Some(path) => backend::tab_watch(self.win, view, &path.to_string_lossy()),
            None => backend::tab_unwatch(self.win, view),
        }
    }

    fn unwatch_tab(&mut self, _id: u64) {
        let view = self.view_id;
        backend::tab_unwatch(self.win, view);
    }

    pub fn on_file_changed(&mut self, win: u64, _id: u64) {
        if win != self.win {
            return;
        }
        let logical = self.active;
        self.check_disk(logical);
    }

    fn check_disk(&mut self, id: u64) {
        let (path, busy) = match self.tab(id) {
            Some(tab) => (tab.path.clone(), self.saving || !tab.has_doc || !tab.ready),
            None => return,
        };
        let Some(path) = path else {
            return;
        };
        if busy {
            return;
        }

        if !path.exists() {
            let notify = match self.tab_mut(id) {
                Some(tab) if !tab.missing_notified => {
                    tab.missing_notified = true;
                    true
                }
                _ => false,
            };
            if notify {
                self.toast_tab(id, "The file was removed from disk", "error");
            }
            return;
        }
        if let Some(tab) = self.tab_mut(id) {
            tab.missing_notified = false;
        }

        let kind = self.tab(id).map(|tab| tab.kind).unwrap_or("markdown");
        if kind == "binary" {
            let signature = files::file_signature(&path);
            let (changed, offset, length) = match self.tab(id) {
                Some(tab) => (
                    tab.external_seen != signature,
                    tab.hex_offset,
                    tab.hex_length,
                ),
                None => return,
            };
            if changed {
                if let Some(tab) = self.tab_mut(id) {
                    tab.external_seen = signature;
                    tab.hex_cache = None;
                }
                self.send_binary(id, 0, offset, length, true);
                self.toast_tab(id, "Reloaded changes from disk", "");
            }
            self.watch_tab(id, Some(&path));
            return;
        }
        if matches!(kind, "pdf" | "epub" | "cbz") {
            let signature = files::file_signature(&path);
            let changed = self
                .tab(id)
                .map(|tab| tab.external_seen != signature)
                .unwrap_or(false);
            if changed {
                if let Some(tab) = self.tab_mut(id) {
                    tab.external_seen = signature;
                }
                self.send_document(id, "", true);
                self.toast_tab(id, "Reloaded changes from disk", "");
            }
            self.watch_tab(id, Some(&path));
            return;
        }
        let (text, eol, _, encoding) = match Self::read_document(&path, kind) {
            Ok(value) => value,
            Err(_) => return,
        };
        let (dirty, saved) = match self.tab(id) {
            Some(tab) => (tab.dirty, tab.saved_text.clone()),
            None => return,
        };
        if let Some(tab) = self.tab_mut(id) {
            tab.eol = eol;
            tab.encoding = encoding;
        }

        if text == saved {
            if let Some(tab) = self.tab_mut(id) {
                tab.external_seen = None;
            }
            // An atomic save replaces the file, so the old vnode watcher is
            // spent even when the contents already match what we have.
            self.watch_tab(id, Some(&path));
            return;
        }

        if dirty {
            let changed =
                self.tab(id).and_then(|tab| tab.external_seen.as_deref()) != Some(text.as_str());
            if changed {
                if let Some(tab) = self.tab_mut(id) {
                    tab.external_seen = Some(text);
                }
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                self.js_call(id, "externalChange", Some(json!({"name": name})));
            }
            self.watch_tab(id, Some(&path));
        } else {
            if let Some(tab) = self.tab_mut(id) {
                tab.external_seen = None;
                tab.saved_text = text.clone();
            }
            self.send_document(id, &text, true);
            self.toast_tab(id, "Reloaded changes from disk", "");
            self.watch_tab(id, Some(&path));
        }
    }

    // ------------------------------------------------------------------
    // Dialogs, closing and quitting
    // ------------------------------------------------------------------
    fn ask_open(&mut self) {
        if self.busy() {
            return;
        }
        let current = self.active_tab().and_then(|tab| tab.path.clone());
        let dir = current
            .as_ref()
            .and_then(|path| path.parent())
            .map(|path| path.to_string_lossy().into_owned());
        let request = self.new_request();
        self.path_callbacks.insert(
            request,
            Box::new(|app, chosen| {
                if let Some(path) = chosen {
                    app.open_path_replacing_single(path);
                }
            }),
        );
        backend::dialog_open(self.win, request, dir.as_deref());
    }

    fn ask_open_folder(&mut self) {
        if self.busy() {
            return;
        }
        let dir = self.project.clone().or_else(default_directory);
        let dir_text = dir.map(|path| path.to_string_lossy().into_owned());
        let request = self.new_request();
        self.path_callbacks.insert(
            request,
            Box::new(|app, chosen| {
                if let Some(path) = chosen {
                    if path.is_dir() {
                        app.add_folder_root(path);
                    }
                }
            }),
        );
        backend::dialog_folder(self.win, request, dir_text.as_deref());
    }

    pub fn on_window_should_close(&mut self, win: u64) {
        if win != self.win {
            return;
        }
        self.request_close();
    }

    /// Close after the current shell callback returns. Closing the window from
    /// inside a native `should-close` callback would re-enter the shell's close
    /// handling (AppKit) or destroy the window mid-message (Win32).
    fn close_window_soon(&mut self) {
        self.save_session();
        let request = self.new_request();
        self.timers.insert(
            request,
            Box::new(|app| {
                app.force_close = true;
                backend::close_window(app.win);
            }),
        );
        backend::later(self.win, request, 0);
    }

    fn request_close(&mut self) {
        if self.force_close {
            backend::close_window(self.win);
            return;
        }
        if self.busy() {
            return;
        }

        let dirty: Vec<(u64, String)> = self
            .tabs
            .iter()
            .filter(|tab| tab.dirty)
            .map(|tab| (tab.id, Self::tab_name(tab)))
            .collect();
        if dirty.is_empty() {
            self.close_window_soon();
            return;
        }

        let count = dirty.len();
        let first_id = dirty[0].0;
        let message = if count == 1 {
            i18n::tr("Save changes to “{name}” before closing?")
                .replace("{name}", &dirty[0].1)
        } else {
            i18n::tr("Save changes to {count} documents before closing?")
                .replace("{count}", &count.to_string())
        };
        let accept = if count == 1 {
            i18n::tr("Save")
        } else {
            i18n::tr("Save All")
        };
        let reject = if count == 1 {
            i18n::tr("Discard Changes")
        } else {
            i18n::tr("Discard All")
        };

        self.closing = true;
        let request = self.new_request();
        self.confirm_callbacks.insert(
            request,
            Box::new(move |app, answer| match answer {
                Confirm::Cancel => {
                    app.closing = false;
                }
                Confirm::Reject => {
                    for tab in &mut app.tabs {
                        tab.dirty = false;
                    }
                    app.closing = false;
                    app.close_window_soon();
                }
                Confirm::Accept => {
                    if count == 1 {
                        app.request_save_tab(
                            first_id,
                            false,
                            Some(Box::new(|app, saved| {
                                app.closing = false;
                                if saved {
                                    app.close_window_soon();
                                }
                            })),
                        );
                    } else {
                        app.save_all_dirty();
                    }
                }
            }),
        );
        backend::dialog_confirm(
            self.win,
            request,
            &message,
            i18n::tr("Your changes will be lost if you don’t save them."),
            accept,
            reject,
            i18n::tr("Cancel"),
        );
    }

    /// A window has finished its part of an app quit. On macOS the other
    /// windows are prompted in turn before the process terminates.
    fn finish_quit_window(&mut self) {
        #[cfg(target_os = "macos")]
        {
            crate::macos::quit_window_ready(self.win);
        }
        #[cfg(target_os = "windows")]
        {
            crate::windows::quit_window_ready(self.win);
        }
    }

    fn cancel_quit_window(&mut self) {
        #[cfg(target_os = "macos")]
        {
            crate::macos::quit_cancelled();
        }
        #[cfg(target_os = "windows")]
        {
            crate::windows::quit_cancelled();
        }
    }

    /// Clear the transient quit flags after a quit was cancelled. Windows that
    /// were already saved earlier in the same quit must not treat their next
    /// close as another quit.
    pub fn clear_quit_flags(&mut self) {
        self.quitting = false;
        self.closing = false;
    }

    /// Ask the platform shell for another top-level window. macOS creates it
    /// from the same process; the request is deferred until the current native
    /// callback has released the app registry.
    fn request_new_window(&mut self) {
        #[cfg(target_os = "macos")]
        {
            crate::macos::request_new_window();
        }
        #[cfg(target_os = "windows")]
        {
            crate::windows::request_new_window();
        }
    }

    /// Start an app-wide quit from web UI code. Native macOS menu commands go
    /// through `mdv_rust_quit_request` instead.
    fn request_app_quit(&mut self) {
        #[cfg(target_os = "macos")]
        {
            crate::macos::request_quit_from_web();
        }
        #[cfg(target_os = "windows")]
        {
            crate::windows::request_quit_from_web();
        }
    }

    fn save_all_dirty(&mut self) {
        let next = self.tabs.iter().find(|tab| tab.dirty).map(|tab| tab.id);
        match next {
            None => {
                self.closing = false;
                if self.quitting {
                    self.finish_quit_window();
                } else {
                    self.close_window_soon();
                }
            }
            Some(id) => {
                self.request_save_tab(
                    id,
                    false,
                    Some(Box::new(move |app, saved| {
                        if saved {
                            app.save_all_dirty();
                        } else {
                            app.quitting = false;
                            app.closing = false;
                            app.cancel_quit_window();
                        }
                    })),
                );
            }
        }
    }

    pub fn request_quit(&mut self) -> i32 {
        if self.debug {
            eprintln!("mdview: quit requested");
        }
        if !self.path_callbacks.is_empty() || !self.confirm_callbacks.is_empty() || self.saving {
            return -1;
        }

        let dirty: Vec<(u64, String)> = self
            .tabs
            .iter()
            .filter(|tab| tab.dirty)
            .map(|tab| (tab.id, Self::tab_name(tab)))
            .collect();
        if dirty.is_empty() {
            return 1;
        }

        let count = dirty.len();
        let message = if count == 1 {
            i18n::tr("Save changes to “{name}” before quitting?")
                .replace("{name}", &dirty[0].1)
        } else {
            i18n::tr("Save changes to {count} documents before quitting?")
                .replace("{count}", &count.to_string())
        };
        let accept = if count == 1 {
            i18n::tr("Save")
        } else {
            i18n::tr("Save All")
        };

        self.closing = true;
        self.quitting = false;
        let request = self.new_request();
        self.confirm_callbacks.insert(
            request,
            Box::new(move |app, answer| match answer {
                Confirm::Cancel => {
                    app.closing = false;
                    app.quitting = false;
                    app.cancel_quit_window();
                }
                Confirm::Reject => {
                    for tab in &mut app.tabs {
                        tab.dirty = false;
                    }
                    app.closing = false;
                    app.quitting = true;
                    app.finish_quit_window();
                }
                Confirm::Accept => {
                    app.quitting = true;
                    app.save_all_dirty();
                }
            }),
        );
        backend::dialog_confirm(
            self.win,
            request,
            &message,
            i18n::tr("Your changes will be lost if you don’t save them."),
            accept,
            i18n::tr("Discard Changes"),
            i18n::tr("Cancel"),
        );
        0
    }

    fn show_error(&mut self, title: &str, detail: &str) {
        backend::dialog_alert(self.win, title, detail);
    }

    fn open_external(&mut self, uri: &str) {
        if !is_external_scheme(uri) && !uri.starts_with("file:") {
            return;
        }
        backend::open_external(uri);
    }

    // ------------------------------------------------------------------
    // Export
    // ------------------------------------------------------------------
    fn handle_export_data(&mut self, payload: &Value) {
        if !self.active_has_doc() || self.busy() {
            return;
        }

        let html = payload
            .get("html")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let title = payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Untitled")
            .to_string();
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
            .unwrap_or("light")
            .to_string();
        let source_path = payload
            .get("sourcePath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let document = build_export(
            &html,
            &title,
            has_math,
            has_code,
            &theme,
            &source_path,
            &self.assets,
        );

        let current = self.active_tab().and_then(|tab| tab.path.clone());
        let dir = match &current {
            Some(path) => path
                .parent()
                .map(|parent| parent.to_string_lossy().into_owned()),
            None => default_directory().map(|path| path.to_string_lossy().into_owned()),
        };
        let name = match &current {
            Some(path) => format!(
                "{}.html",
                path.file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "Untitled".to_string())
            ),
            None => "Untitled.html".to_string(),
        };

        let request = self.new_request();
        self.path_callbacks.insert(
            request,
            Box::new(move |app, chosen| {
                let Some(mut path) = chosen else {
                    return;
                };
                if path.extension().is_none() {
                    path.set_extension("html");
                }
                if let Err(error) = files::write_text(&path, &document) {
                    app.show_error(i18n::tr("Could not export the file"), &error.to_string());
                    return;
                }
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                app.toast(&format!("Exported {name}"), "success");
            }),
        );
        backend::dialog_save(
            self.win,
            request,
            dir.as_deref(),
            &name,
            "html",
            i18n::tr("Export as HTML"),
        );
    }

    // ------------------------------------------------------------------
    // Footnotes and voice notes
    // ------------------------------------------------------------------
    fn footnote_reply(&mut self, id: u64, request: u64, result: Result<Value, String>) {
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
        self.js_call(id, "footnoteResult", Some(payload));
    }

    fn start_footnotes_import(&mut self, id: u64, request: u64) {
        if self.busy() {
            self.footnote_reply(id, request, Err("The window is busy".to_string()));
            return;
        }
        let dir = self
            .active_tab()
            .and_then(|tab| tab.path.as_ref())
            .and_then(|path| path.parent())
            .map(|path| path.to_string_lossy().into_owned())
            .or_else(|| default_directory().map(|path| path.to_string_lossy().into_owned()));
        let dialog_request = self.new_request();
        self.path_callbacks.insert(
            dialog_request,
            Box::new(move |app, chosen| {
                let result = match chosen {
                    None => Ok(json!({ "cancelled": true })),
                    Some(path) => crate::footnotes::read_export_bundle(&path),
                };
                app.footnote_reply(id, request, result);
            }),
        );
        backend::dialog_open(self.win, dialog_request, dir.as_deref());
    }

    fn start_footnotes_export(&mut self, id: u64, payload: &Value) {
        let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
        if self.busy() {
            self.footnote_reply(id, request, Err("The window is busy".to_string()));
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
        let title = if title == "Export footnotes archive" {
            i18n::tr("Export footnotes archive").to_string()
        } else {
            title
        };
        let dir = self
            .active_tab()
            .and_then(|tab| tab.path.as_ref())
            .and_then(|path| path.parent())
            .map(|path| path.to_string_lossy().into_owned())
            .or_else(|| default_directory().map(|path| path.to_string_lossy().into_owned()));
        let dialog_request = self.new_request();
        self.path_callbacks.insert(
            dialog_request,
            Box::new(move |app, chosen| {
                let Some(mut path) = chosen else {
                    app.footnote_reply(id, request, Ok(json!({ "cancelled": true })));
                    return;
                };
                if path.extension().is_none() {
                    path.set_extension("zip");
                }
                let result = crate::footnotes::write_export_archive(
                    &path, &text, &manifest, &files,
                )
                .map(|_| {
                    json!({
                        "path": path.to_string_lossy(),
                        "name": path
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                    })
                });
                app.footnote_reply(id, request, result);
            }),
        );
        backend::dialog_save(
            self.win,
            dialog_request,
            dir.as_deref(),
            &name,
            "zip",
            &title,
        );
    }

    fn handle_footnotes_message(&mut self, logical: u64, kind: &str, payload: &Value) -> bool {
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
                self.footnote_reply(logical, request, result);
                true
            }
            "footnotes-fingerprint" => {
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                let result = Ok(crate::footnotes::document_fingerprint(path, text));
                self.footnote_reply(logical, request, result);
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
                self.footnote_reply(logical, request, result);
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
                self.footnote_reply(logical, request, result);
                true
            }
            "read-asset" => {
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let result = if path.trim().is_empty() {
                    Err("Missing asset path".to_string())
                } else {
                    files::read_asset_base64(&self.assets, path, files::MAX_ASSET_BYTES)
                        .map(|(data, size)| json!({ "path": path, "size": size, "data": data }))
                };
                self.footnote_reply(logical, request, result);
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
                self.footnote_reply(logical, request, result);
                true
            }
            "footnotes-move" => {
                let from = payload.get("from").and_then(Value::as_str).unwrap_or("");
                let to = payload.get("to").and_then(Value::as_str).unwrap_or("");
                let result = crate::footnotes::move_document(from, to)
                    .map(|_| json!({ "from": from, "to": to }));
                self.footnote_reply(logical, request, result);
                true
            }
            "footnote-audio-save" => {
                let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
                let mime = payload.get("mime").and_then(Value::as_str).unwrap_or("");
                let data = payload.get("data").and_then(Value::as_str).unwrap_or("");
                let result = crate::footnotes::save_audio(id, mime, data);
                self.footnote_reply(logical, request, result);
                true
            }
            "footnote-audio-load" => {
                let file = payload.get("file").and_then(Value::as_str).unwrap_or("");
                let result = crate::footnotes::load_audio(file);
                self.footnote_reply(logical, request, result);
                true
            }
            "footnotes-import-request" => {
                self.start_footnotes_import(logical, request);
                true
            }
            "footnotes-export-request" => {
                self.start_footnotes_export(logical, payload);
                true
            }
            _ => false,
        }
    }

    // ------------------------------------------------------------------
    // View state
    // ------------------------------------------------------------------
    fn apply_view_mode(&mut self, mode: &str, source: Option<u64>) {
        let mode = match mode {
            "edit" | "split" | "preview" => mode,
            _ => "split",
        };
        if self.active != 0 {
            if let Some(tab) = self.tab_mut(self.active) {
                tab.mode = mode.to_string();
            }
        }
        self.mode = mode.to_string();
        backend::window_sync_mode(self.win, mode);
        if source.is_none() {
            self.js_call_active("setViewMode", Some(json!({"mode": mode})));
        }
        self.sync_shell_ui();
        self.save_session();
    }

    fn apply_theme(&mut self, theme: &str, source: Option<u64>) {
        let theme = if theme == "dark" { "dark" } else { "light" };
        self.theme = theme.to_string();
        backend::window_apply_theme(self.win, theme);
        backend::tab_set_background(self.win, self.view_id, background_color(theme));
        if self.native_sidebar {
            backend::tab_set_background(
                self.win,
                self.sidebar_view_id,
                sidebar_background_color(theme),
            );
            if self.sidebar_ready {
                self.js_call_sidebar("setTheme", Some(json!({"theme": theme})));
            }
        }
        if source.is_none() {
            self.js_call_active("setTheme", Some(json!({"theme": theme})));
        }
        self.sync_shell_ui();
    }

    fn apply_zoom(&mut self, level: f64, source: Option<u64>) {
        let level = level.clamp(0.5, 3.0);
        self.zoom = level;
        backend::tab_set_zoom(self.win, self.view_id, level);
        if source.is_none() {
            self.js_call_active("setZoomState", Some(json!({"level": level})));
        }
    }

    /// The OS light/dark appearance changed. Tabs that are following the
    /// system apply it; tabs with an explicit theme ignore the message.
    pub fn on_system_theme_changed(&mut self, dark: i32) {
        let system_theme = if dark != 0 { "dark" } else { "light" };
        if self.system_theme == system_theme {
            return;
        }
        self.system_theme = system_theme.to_string();
        if self.debug {
            eprintln!("mdview: system theme changed to {system_theme}");
        }
        self.js_call_active(
            "systemThemeChanged",
            Some(json!({ "systemTheme": system_theme })),
        );
    }

    fn update_ui_state(
        &mut self,
        source: u64,
        mode: Option<&str>,
        theme: Option<&str>,
        has_doc: Option<bool>,
    ) {
        if !self.view_ready || self.active != source {
            return;
        }

        if let Some(mode) = mode {
            if ["edit", "split", "preview"].contains(&mode) {
                let changed = self.mode != mode
                    || self
                        .tab(source)
                        .map(|tab| tab.mode != mode)
                        .unwrap_or(false);
                if let Some(tab) = self.tab_mut(source) {
                    tab.mode = mode.to_string();
                }
                self.mode = mode.to_string();
                backend::window_sync_mode(self.win, mode);
                if changed {
                    self.sync_shell_ui();
                    self.save_session();
                }
            }
        }

        if let Some(theme) = theme {
            if (theme == "light" || theme == "dark") && self.theme != theme {
                self.apply_theme(theme, Some(source));
            }
        }

        if let Some(has_doc) = has_doc {
            if has_doc {
                let changed = match self.tab_mut(source) {
                    Some(tab) if !tab.has_doc => {
                        tab.has_doc = true;
                        true
                    }
                    _ => false,
                };
                if changed {
                    self.update_chrome();
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Bridge
    // ------------------------------------------------------------------
    pub fn on_bridge(&mut self, win: u64, id: u64, json: &str) {
        if win != self.win {
            return;
        }
        let Ok(payload) = serde_json::from_str::<Value>(json) else {
            return;
        };
        let Some(kind) = payload.get("type").and_then(Value::as_str) else {
            return;
        };
        if self.native_sidebar && id == self.sidebar_view_id {
            self.handle_sidebar_bridge(kind, &payload);
            return;
        }
        let logical = self.active;
        let incoming_text = payload
            .get("text")
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(text) = &incoming_text {
            if let Some(active) = self.tab_mut(self.active) {
                active.text = text.clone();
            }
        }

        if self.handle_footnotes_message(logical, kind, &payload) {
            return;
        }

        match kind {
            "changed" => {
                let dirty = payload
                    .get("dirty")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let changed = match self.tab_mut(logical) {
                    Some(tab) if tab.dirty != dirty => {
                        tab.dirty = dirty;
                        true
                    }
                    _ => false,
                };
                if changed {
                    self.update_tab_label(logical);
                    if self.active == logical {
                        self.update_chrome();
                    }
                }
            }
            "ui-state" => {
                let mode = payload.get("mode").and_then(Value::as_str);
                let theme = payload.get("theme").and_then(Value::as_str);
                let has_doc = payload.get("hasDoc").and_then(Value::as_bool);
                self.update_ui_state(logical, mode, theme, has_doc);
            }
            "save-request" => self.request_save_tab(logical, false, None),
            "save-as-request" => self.request_save_tab(logical, true, None),
            "autosave-request" => self.autosave_tab(logical),
            "open-request" => self.ask_open(),
            "open-folder-request" => self.ask_open_folder(),
            "companion-open-request" => self.ask_open_companion(),
            "companion-save" => self.save_companion(logical, &payload),
            "companion-close" => self.close_companion(logical),
            "companion-focus" => {
                let focused = payload
                    .get("focused")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(tab) = self.tab_mut(logical) {
                    tab.companion_focused = focused;
                }
            }
            "code-options" => {
                if let Some(encoding) = payload.get("encoding").and_then(Value::as_str) {
                    if is_known_encoding(encoding) {
                        if let Some(tab) = self.tab_mut(logical) {
                            tab.encoding = encoding.to_string();
                        }
                    }
                }
            }
            "set-language" => {
                if let Some(language) = payload.get("language").and_then(Value::as_str) {
                    if files::is_known_language(language) {
                        if let Some(tab) = self.tab_mut(logical) {
                            tab.language = files::known_language(language);
                        }
                    }
                }
            }
            "set-kind" => {
                let kind =
                    files::document_kind_from_wire(payload.get("kind").and_then(Value::as_str));
                self.set_untitled_kind(logical, kind);
            }
            "jq-run" => {
                let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
                let filter = payload.get("filter").and_then(Value::as_str).unwrap_or(".");
                let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                let result = crate::jq::run(text, filter);
                self.js_call(
                    logical,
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
                    for tab in self.tabs.iter_mut() {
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
                    self.apply_binary_edit(logical, request, offset, &data);
                } else {
                    self.js_call(
                        logical,
                        "binaryEditError",
                        Some(json!({
                            "request": request,
                            "error": "Invalid byte payload",
                        })),
                    );
                }
            }
            "binary-as-text" => self.open_binary_as_text(logical),
            "hex-request" => {
                let is_binary = self
                    .tab(logical)
                    .map(|tab| tab.kind == "binary")
                    .unwrap_or(false);
                if is_binary {
                    let request = payload.get("request").and_then(Value::as_u64).unwrap_or(0);
                    let offset = payload.get("offset").and_then(Value::as_u64).unwrap_or(0);
                    let length = payload
                        .get("length")
                        .and_then(Value::as_u64)
                        .unwrap_or(crate::hexview::window_bytes());
                    self.send_binary(logical, request, offset, length, false);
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
                let path = self
                    .tab(logical)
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
                self.js_call(logical, "hexSearchResult", Some(response));
            }
            "list-dir" => {
                let request = payload.get("id").and_then(Value::as_u64).unwrap_or(0);
                let path = payload
                    .get("path")
                    .and_then(Value::as_str)
                    .map(PathBuf::from);
                let entries = path.as_deref().map(directory_entries).unwrap_or_default();
                self.js_call(
                    logical,
                    "projectDir",
                    Some(json!({
                        "id": request,
                        "path": path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                        "entries": entries,
                    })),
                );
            }
            "new-request" => {
                let doc_kind =
                    files::document_kind_from_wire(payload.get("kind").and_then(Value::as_str));
                self.new_document(doc_kind);
            }
            "new-tab-request" => self.new_document("markdown"),
            "new-window-request" => self.request_new_window(),
            "reload-request" => self.reload_tab(logical, true),
            "close-request" => {
                self.close_tab_by_id(logical);
            }
            "select-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    if let Some(text) = incoming_text.clone() {
                        if let Some(active) = self.tab_mut(self.active) {
                            active.text = text;
                        }
                    }
                    self.select_tab(tab);
                }
            }
            "close-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    if tab == self.active {
                        if let Some(text) = incoming_text.clone() {
                            if let Some(active) = self.tab_mut(self.active) {
                                active.text = text;
                            }
                        }
                    }
                    self.close_tab_by_id(tab);
                }
            }
            "move-tab" => {
                let tab = payload.get("tab").and_then(Value::as_u64);
                let index = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize);
                if let (Some(tab), Some(index)) = (tab, index) {
                    self.move_tab(tab, index);
                }
            }
            "set-tab-pinned" => {
                let tab = payload.get("tab").and_then(Value::as_u64);
                let pinned = payload.get("pinned").and_then(Value::as_bool);
                if let (Some(tab), Some(pinned)) = (tab, pinned) {
                    self.set_tab_pinned(tab, pinned);
                }
            }
            "command" => {
                let command = payload.get("command").and_then(Value::as_i64).unwrap_or(0);
                let tab = payload.get("tab").and_then(Value::as_u64).unwrap_or(0);
                self.on_command(self.win, tab, command as i32);
            }
            "quit-request" => {
                self.request_app_quit();
            }
            "set-ui-language" => {
                if let Some(locale) = payload.get("locale").and_then(Value::as_str) {
                    crate::i18n::set_locale(locale);
                    if self.debug {
                        eprintln!("mdview: ui language -> {locale}");
                    }
                    backend::set_language(locale);
                }
            }
            "keep-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    self.keep_tab(tab);
                }
            }
            "sidebar-set" => {
                let open = payload
                    .get("open")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                self.set_sidebar_open(open, true);
            }
            "workspace-toc" => {
                if let Some(key) = payload.get("key").and_then(Value::as_str) {
                    let entries = payload
                        .get("entries")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    self.workspace_tocs.insert(key.to_string(), entries.clone());
                    self.js_call_sidebar(
                        "setWorkspaceToc",
                        Some(json!({"key": key, "entries": entries})),
                    );
                }
            }
            "close-root" => {
                if let Some(path) = payload.get("path").and_then(Value::as_str) {
                    self.remove_folder_root(path);
                }
            }
            "open-path" => {
                let value = payload
                    .get("uri")
                    .or_else(|| payload.get("path"))
                    .and_then(Value::as_str);
                let preview = payload
                    .get("preview")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(value) = value {
                    if let Some(text) = incoming_text.clone() {
                        if let Some(active) = self.tab_mut(self.active) {
                            active.text = text;
                        }
                    }
                    if let Some(path) = files::uri_to_path(value) {
                        self.open_project_file_mode(path, preview);
                    }
                }
            }
            "open-external" => {
                if let Some(uri) = payload.get("uri").and_then(Value::as_str) {
                    self.open_external(uri);
                }
            }
            "zoom" => {
                if let Some(level) = payload.get("level").and_then(Value::as_f64) {
                    self.apply_zoom(level, Some(logical));
                }
            }
            "window" => {
                #[cfg(target_os = "macos")]
                if let Some(action) = payload.get("action").and_then(Value::as_str) {
                    backend::window_action(self.win, action);
                }
            }
            "recents-request" => {
                self.js_call(logical, "setRecents", Some(json!({ "recents": recents::entries() })));
            }
            "export-data" => self.handle_export_data(&payload),
            _ => {}
        }
    }

    fn handle_sidebar_bridge(&mut self, kind: &str, payload: &Value) {
        match kind {
            "select-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    self.capture_active_text(Box::new(move |app| app.select_tab(tab)));
                }
            }
            "close-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    self.capture_active_text(Box::new(move |app| app.close_tab_by_id(tab)));
                }
            }
            "close-root" => {
                if let Some(path) = payload.get("path").and_then(Value::as_str) {
                    self.remove_folder_root(path);
                }
            }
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
                    self.capture_active_text(Box::new(move |app| {
                        app.open_project_file_mode(path, preview);
                    }));
                }
            }
            "list-dir" => {
                let request = payload.get("id").and_then(Value::as_u64).unwrap_or(0);
                let path = payload
                    .get("path")
                    .and_then(Value::as_str)
                    .map(PathBuf::from);
                let entries = path.as_deref().map(directory_entries).unwrap_or_default();
                self.js_call_sidebar(
                    "projectDir",
                    Some(json!({
                        "id": request,
                        "path": path.as_ref().map(|path| path.to_string_lossy().into_owned()),
                        "entries": entries,
                    })),
                );
            }
            "open-request" => {
                self.capture_active_text(Box::new(|app| app.ask_open()));
            }
            "open-folder-request" => self.ask_open_folder(),
            "new-request" => {
                let doc_kind =
                    files::document_kind_from_wire(payload.get("kind").and_then(Value::as_str));
                self.capture_active_text(Box::new(move |app| app.new_document(doc_kind)));
            }
            "new-tab-request" => {
                self.capture_active_text(Box::new(|app| app.new_document("markdown")));
            }
            "new-window-request" => self.request_new_window(),
            "reload-request" => {
                let id = self.active;
                self.reload_tab(id, true);
            }
            "quit-request" => self.request_app_quit(),
            "sidebar-set" => {
                let open = payload
                    .get("open")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                self.set_sidebar_open(open, true);
            }
            "sidebar-resize-start" => {
                if self.native_sidebar {
                    backend::sidebar_resize_start(self.win);
                }
            }
            "keep-tab" => {
                if let Some(tab) = payload.get("tab").and_then(Value::as_u64) {
                    self.keep_tab(tab);
                }
            }
            "open-workspace-toc" => {
                let key = payload
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let tab = payload
                    .get("tab")
                    .and_then(Value::as_u64)
                    .unwrap_or(self.active);
                if self.tab(tab).is_none() {
                    return;
                }
                if self.active == tab {
                    self.js_call(tab, "openWorkspaceTocEntry", Some(json!({"key": key})));
                    return;
                }
                self.capture_active_text(Box::new(move |app| {
                    app.select_tab(tab);
                    let request = app.new_request();
                    app.timers.insert(
                        request,
                        Box::new(move |app| {
                            app.js_call(tab, "openWorkspaceTocEntry", Some(json!({"key": key})));
                        }),
                    );
                    backend::later(app.win, request, 120);
                }));
            }
            "set-ui-language" => {
                if let Some(locale) = payload.get("locale").and_then(Value::as_str) {
                    crate::i18n::set_locale(locale);
                    backend::set_language(locale);
                }
            }
            "open-external" => {
                if let Some(uri) = payload.get("uri").and_then(Value::as_str) {
                    self.open_external(uri);
                }
            }
            _ => {}
        }
    }

    #[cfg(target_os = "macos")]
    pub fn on_tab_move(&mut self, win: u64, tab: u64, index: usize) {
        if win != self.win {
            return;
        }
        self.move_tab(tab, index);
    }

    #[cfg(target_os = "macos")]
    pub fn on_tab_set_pinned(&mut self, win: u64, tab: u64, pinned: bool) {
        if win != self.win {
            return;
        }
        self.set_tab_pinned(tab, pinned);
    }

    pub fn on_command(&mut self, win: u64, tab: u64, command: i32) {
        if win != self.win {
            return;
        }
        match command {
            backend::CMD_NEW => self.prompt_new_document(),
            backend::CMD_NEW_TAB => self.new_document("markdown"),
            backend::CMD_NEW_WINDOW => self.request_new_window(),
            backend::CMD_OPEN => self.ask_open(),
            backend::CMD_OPEN_FOLDER => self.ask_open_folder(),
            backend::CMD_SAVE => self.request_save(false, None),
            backend::CMD_SAVE_AS => self.request_save(true, None),
            backend::CMD_RELOAD => {
                let id = self.active;
                self.reload_tab(id, true);
            }
            backend::CMD_EXPORT => {
                if self.active_has_doc() {
                    self.js_call_active("sendExport", None);
                }
            }
            backend::CMD_FULLSCREEN => backend::window_toggle_fullscreen(self.win),
            backend::CMD_SHORTCUTS => self.js_call_active("showShortcuts", None),
            backend::CMD_SETTINGS => self.js_call_active("showSettings", None),
            backend::CMD_CLOSE_TAB => {
                let id = if tab != 0 { tab } else { self.active };
                self.close_tab_by_id(id);
            }
            backend::CMD_SELECT_TAB => {
                if tab != 0 {
                    self.select_tab(tab);
                }
            }
            backend::CMD_MODE_EDIT => self.apply_view_mode("edit", None),
            backend::CMD_MODE_SPLIT => self.apply_view_mode("split", None),
            backend::CMD_MODE_PREVIEW => self.apply_view_mode("preview", None),
            backend::CMD_TOGGLE_THEME => self.js_call_active("toggleTheme", None),
            backend::CMD_SYSTEM_THEME => self.js_call_active("useSystemTheme", None),
            backend::CMD_ZOOM_IN => self.apply_zoom(self.zoom + 0.1, None),
            backend::CMD_ZOOM_OUT => self.apply_zoom(self.zoom - 0.1, None),
            backend::CMD_ZOOM_RESET => self.apply_zoom(1.0, None),
            backend::CMD_UNDO => self.js_call_active("undo", None),
            backend::CMD_REDO => self.js_call_active("redo", None),
            backend::CMD_SELECT_ALL => self.js_call_active("selectAll", None),
            backend::CMD_ABOUT => backend::show_about(self.win, VERSION),
            _ => {}
        }
    }

    // ------------------------------------------------------------------
    // JS helpers
    // ------------------------------------------------------------------
    fn new_request(&mut self) -> u64 {
        NEXT_REQUEST.fetch_add(1, Ordering::Relaxed)
    }

    fn capture_active_text(&mut self, then: Box<dyn FnOnce(&mut App)>) {
        if self.active == 0 || !self.view_ready {
            then(self);
            return;
        }
        let id = self.active;
        self.eval_js(
            id,
            "window.mdtool.getContent(false)",
            Box::new(move |app, raw| {
                if let Some(text) = parse_editor_text(raw.as_deref()) {
                    if let Some(tab) = app.tab_mut(id) {
                        tab.text = text;
                    }
                }
                then(app);
            }),
        );
    }

    fn eval_js(&mut self, id: u64, script: &str, callback: JsCallback) {
        let ready = self.tab(id).map(|tab| tab.ready).unwrap_or(false);
        if !ready {
            if self.debug {
                eprintln!("mdview: JS skipped, tab {id} is not ready yet");
            }
            callback(self, None);
            return;
        }
        let request = self.new_request();
        self.js_callbacks.insert(request, callback);
        backend::tab_eval(self.win, self.view_id, script, request, true);
    }

    fn js_call(&mut self, id: u64, function: &str, payload: Option<Value>) {
        let script = match payload {
            None => format!("window.mdtool.{function}();"),
            Some(payload) => format!(
                "window.mdtool.{function}({});",
                serde_json::to_string(&payload).unwrap_or_else(|_| "null".to_string())
            ),
        };
        self.eval_js(id, &script, Box::new(|_, _| {}));
    }

    fn eval_js_sidebar(&mut self, script: &str, callback: JsCallback) {
        if !self.sidebar_ready {
            if self.debug {
                eprintln!("mdview: JS skipped, sidebar is not ready yet");
            }
            callback(self, None);
            return;
        }
        let request = self.new_request();
        self.js_callbacks.insert(request, callback);
        backend::tab_eval(self.win, self.sidebar_view_id, script, request, true);
    }

    fn js_call_sidebar(&mut self, function: &str, payload: Option<Value>) {
        if !self.native_sidebar {
            return;
        }
        let script = match payload {
            None => format!("window.mdtool.{function}();"),
            Some(payload) => format!(
                "window.mdtool.{function}({});",
                serde_json::to_string(&payload).unwrap_or_else(|_| "null".to_string())
            ),
        };
        self.eval_js_sidebar(&script, Box::new(|_, _| {}));
    }

    fn js_call_active(&mut self, function: &str, payload: Option<Value>) {
        if self.active != 0 {
            let id = self.active;
            self.js_call(id, function, payload);
        }
    }

    fn send_init_tab(&mut self, id: u64) {
        let welcome = self
            .tab(id)
            .map(|tab| !tab.has_doc && tab.path.is_none())
            .unwrap_or(false);
        let mode = self
            .tab(id)
            .map(|tab| tab.mode.clone())
            .unwrap_or_else(|| self.mode.clone());
        let roots: Vec<Value> = self
            .roots
            .iter()
            .map(|root| {
                json!({
                    "path": root.to_string_lossy(),
                    "name": root
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_else(|| root.to_string_lossy().into_owned()),
                })
            })
            .collect();
        let payload = json!({
            "systemTheme": self.system_theme,
            "mode": mode,
            "theme": self.theme,
            "zoom": self.zoom,
            "cwdHref": files::cwd_uri(),
            "recents": recents::entries(),
            "version": VERSION,
            "platform": PLATFORM,
            "topInset": self.top_inset(),
            "welcome": welcome,
            "workspace": true,
            "nativeSidebar": self.native_sidebar,
            "showSidebar": !self.native_sidebar,
            "sidebarOnly": false,
            "sidebarOpen": self.sidebar_open,
            "roots": roots,
        });
        self.js_call(id, "init", Some(payload));
    }

    fn send_init_sidebar(&mut self) {
        if !self.native_sidebar {
            return;
        }
        let workspace = self.workspace_payload();
        let roots = workspace.get("roots").cloned().unwrap_or_else(|| json!([]));
        let tocs: Vec<Value> = self
            .workspace_tocs
            .iter()
            .map(|(key, entries)| json!({"key": key, "entries": entries}))
            .collect();
        let (has_doc, kind) = match self.active_tab() {
            Some(tab) => (tab.has_doc, tab.kind),
            None => (false, "markdown"),
        };
        let payload = json!({
            "systemTheme": self.system_theme,
            "mode": self.mode,
            "theme": self.theme,
            "zoom": 1.0,
            "cwdHref": files::cwd_uri(),
            "recents": Vec::<Value>::new(),
            "version": VERSION,
            "platform": PLATFORM,
            "topInset": self.top_inset(),
            "welcome": false,
            "workspace": true,
            "sidebarOnly": true,
            "nativeSidebar": true,
            "showSidebar": true,
            "sidebarOpen": self.sidebar_open,
            "roots": roots,
            "workspaceData": workspace,
            "tocs": tocs,
            "hasDoc": has_doc,
            "canSave": has_doc && kind != "binary",
        });
        self.js_call_sidebar("init", Some(payload));
    }

    fn broadcast_sidebar_open(&mut self, open: bool) {
        if self.view_ready && self.active != 0 {
            self.js_call(
                self.active,
                "setSidebarOpen",
                Some(json!({"open": open})),
            );
        }
        if self.native_sidebar && self.sidebar_ready {
            self.js_call_sidebar("setSidebarOpen", Some(json!({"open": open})));
        }
        if !open && self.view_ready {
            backend::tab_focus(self.win, self.view_id);
        }
    }

    fn set_sidebar_open(&mut self, open: bool, animate: bool) {
        if self.sidebar_open == open {
            return;
        }
        self.sidebar_open = open;
        self.save_session();
        self.sidebar_transition = self.sidebar_transition.wrapping_add(1);
        let token = self.sidebar_transition;
        if self.native_sidebar {
            backend::sidebar_set_open(self.win, open, animate);
        }
        if open || !animate {
            self.broadcast_sidebar_open(open);
        }
        if !animate {
            return;
        }
        if self.view_ready && self.active != 0 {
            self.js_call(
                self.active,
                "setSidebarAnimating",
                Some(json!({"animating": true})),
            );
        }
        // Keep the expand button hidden while the sidebar slides away; show
        // it at the collapsed position once the animation has finished.
        let request = self.new_request();
        self.timers.insert(
            request,
            Box::new(move |app| {
                if app.sidebar_transition != token {
                    return;
                }
                if !open {
                    app.broadcast_sidebar_open(false);
                }
                if app.view_ready && app.active != 0 {
                    app.js_call(
                        app.active,
                        "setSidebarAnimating",
                        Some(json!({"animating": false})),
                    );
                }
            }),
        );
        backend::later(self.win, request, 190);
    }

    fn toast(&mut self, text: &str, kind: &str) {
        if self.active != 0 {
            let id = self.active;
            self.toast_tab(id, text, kind);
        } else {
            eprintln!("mdview: {text}");
        }
    }

    fn toast_tab(&mut self, id: u64, text: &str, kind: &str) {
        let ready = self.tab(id).map(|tab| tab.ready).unwrap_or(false);
        if ready {
            self.js_call(id, "toast", Some(json!({"text": text, "kind": kind})));
        } else {
            eprintln!("mdview: {text}");
        }
    }

    // ------------------------------------------------------------------
    // Async results
    // ------------------------------------------------------------------
    pub fn on_js_result(&mut self, request: u64, value: Option<String>) {
        if let Some(callback) = self.js_callbacks.remove(&request) {
            callback(self, value);
        }
    }

    pub fn on_dialog_path(&mut self, request: u64, path: Option<PathBuf>) {
        if let Some(callback) = self.path_callbacks.remove(&request) {
            callback(self, path);
        }
    }

    pub fn on_dialog_answer(&mut self, request: u64, answer: i32) {
        if let Some(callback) = self.confirm_callbacks.remove(&request) {
            callback(self, Confirm::from_code(answer));
        }
    }

    pub fn on_timer(&mut self, request: u64) {
        if let Some(callback) = self.timers.remove(&request) {
            callback(self);
        }
    }
}

/// A sensible folder for a save panel. On Windows a process started from
/// Explorer inherits `System32` as its working directory, so the user profile
/// is a better starting point.
fn default_directory() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let home = std::env::var_os("USERPROFILE").map(PathBuf::from)?;
        let documents = home.join("Documents");
        Some(if documents.is_dir() { documents } else { home })
    }
    #[cfg(not(target_os = "windows"))]
    {
        match std::env::current_dir() {
            Ok(directory) if directory != Path::new("/") => Some(directory),
            _ => std::env::var_os("HOME").map(PathBuf::from),
        }
    }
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

fn parse_editor_text(raw: Option<&str>) -> Option<String> {
    let value: Value = serde_json::from_str(raw?).ok()?;
    value.get("text")?.as_str().map(str::to_string)
}

/// Directory listing for the web project sidebar. Directories sort before
/// files, case-insensitively.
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
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            json!({
                "name": name,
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
