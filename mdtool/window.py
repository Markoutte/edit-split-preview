"""Native window: GTK 3 shell + WebKit2 webview + file/dialog bridge."""

from __future__ import annotations

import json
import os
import sys
from string import Template
from pathlib import Path
from urllib.parse import urlparse

import gi

gi.require_version("WebKit2", "4.1")
gi.require_version("Gtk", "3.0")

from gi.repository import (  # noqa: E402
    Gdk,
    GdkPixbuf,
    Gio,
    GLib,
    GObject,
    Gtk,
    WebKit2,
)

from . import APP_NAME, VERSION  # noqa: E402
from .exporter import build_export  # noqa: E402
from .files import (  # noqa: E402
    cwd_uri,
    dir_uri,
    normalize_newlines,
    normalize_path,
    read_text,
    uri_to_path,
    write_text,
)

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
INDEX_URI = (ASSETS / "index.html").as_uri()

MARKDOWN_EXTENSIONS = (".md", ".markdown", ".mdown", ".mkd", ".mdx", ".txt")
CSV_EXTENSIONS = (".csv", ".tsv", ".tab")

# Chrome is drawn with the same flat colours as the document surface. No
# gradients, borders or shadows: the header should read as part of the editor.
CHROME_CSS = Template("""
window.flat-window {
    background-color: $bg;
}
headerbar.flat-header {
    background-color: $bg;
    background-image: none;
    border-width: 0;
    box-shadow: none;
    color: $fg;
    min-height: 46px;
    padding: 0 6px;
}
headerbar.flat-header button {
    background-color: transparent;
    background-image: none;
    border-color: transparent;
    border-width: 0;
    box-shadow: none;
    color: $fg;
}
headerbar.flat-header button:hover {
    background-color: $hover;
    color: $fg;
}
headerbar.flat-header button:active {
    background-color: $active;
    color: $fg;
}
headerbar.flat-header button:checked {
    background-color: $checked;
    color: $fg;
}
headerbar.flat-header box.view-mode-group {
    background-color: $group_bg;
    border: 1px solid $group_line;
    border-radius: 8px;
    padding: 2px;
}
headerbar.flat-header button.view-mode {
    border-radius: 0;
    margin: 0;
    padding: 0 12px;
    min-height: 24px;
}
headerbar.flat-header button.view-mode-first {
    border-top-left-radius: 6px;
    border-bottom-left-radius: 6px;
}
headerbar.flat-header button.view-mode-last {
    border-top-right-radius: 6px;
    border-bottom-right-radius: 6px;
}
headerbar.flat-header button.view-mode:checked {
    background-color: $checked;
}
headerbar.flat-header button:disabled {
    color: $disabled;
}
headerbar.flat-header box.window-controls {
    margin-left: 4px;
}
headerbar.flat-header button.window-chip {
    min-width: 30px;
    min-height: 30px;
    padding: 0;
    border-radius: 6px;
}
headerbar.flat-header button.close-chip:hover {
    background-color: #d83b3b;
    color: #ffffff;
}
headerbar.flat-header button.close-chip:active {
    background-color: #b92f2f;
    color: #ffffff;
}
""")

CHROME_PALETTES = {
    "dark": {
        "bg": "#0e1116",
        "fg": "#e6edf3",
        "hover": "rgba(255, 255, 255, 0.075)",
        "active": "rgba(255, 255, 255, 0.12)",
        "checked": "rgba(255, 255, 255, 0.14)",
        "disabled": "rgba(230, 237, 243, 0.32)",
        "group_bg": "rgba(255, 255, 255, 0.055)",
        "group_line": "rgba(255, 255, 255, 0.09)",
    },
    "light": {
        "bg": "#ffffff",
        "fg": "#1b1f24",
        "hover": "rgba(0, 0, 0, 0.055)",
        "active": "rgba(0, 0, 0, 0.09)",
        "checked": "rgba(0, 0, 0, 0.10)",
        "disabled": "rgba(27, 31, 36, 0.32)",
        "group_bg": "rgba(0, 0, 0, 0.035)",
        "group_line": "rgba(0, 0, 0, 0.08)",
    },
}


def is_markdownish(path: str) -> bool:
    return path.lower().endswith(MARKDOWN_EXTENSIONS)


def is_csvish(path: str) -> bool:
    return path.lower().endswith(CSV_EXTENSIONS)


def is_supported(path: str) -> bool:
    return is_markdownish(path) or is_csvish(path)


def document_kind(path: str | None) -> str:
    return "csv" if path and is_csvish(path) else "markdown"


class MainWindow(Gtk.ApplicationWindow):
    __gtype_name__ = "MdviewWindow"

    def __init__(self, app, debug: bool = False):
        super().__init__(application=app)
        self.set_default_size(1180, 800)
        self.set_size_request(620, 460)
        self.set_title(APP_NAME)

        self._debug = debug
        self._system_theme = self._detect_system_theme()

        self.path: str | None = None
        self.saved_text = ""
        self._eol = "\n"
        self.dirty = False
        self._has_doc = False
        self._web_ready = False
        self._pending_path: str | None = None
        self._saving = False
        self._dialog = None
        self._prompting = False
        self._closing = False
        self._force_close = False
        self._monitor = None
        self._monitor_timer = 0
        self._missing_notified = False
        self._external_seen: str | None = None
        self._initialized = False
        self._pending_drop: str | None = None

        self._actions: dict[str, Gio.SimpleAction] = {}
        self.mode_buttons: dict[str, Gtk.ToggleButton] = {}
        self._syncing_modes = False
        self._chrome_css = None

        self._build_actions()
        self._build_header()
        self._build_webview()

        self.connect("delete-event", self._on_delete_event)
        self.connect("destroy", self._on_destroy)

    # ------------------------------------------------------------------
    # Construction
    # ------------------------------------------------------------------
    def _build_actions(self) -> None:
        specs = [
            ("new", self._action_new),
            ("open", self._action_open),
            ("save", self._action_save),
            ("save-as", self._action_save_as),
            ("reload", self._action_reload),
            ("export", self._action_export),
            ("fullscreen", self._action_fullscreen),
            ("shortcuts", self._action_shortcuts),
            ("about", self._action_about),
            ("close", self._action_close),
        ]
        for name, callback in specs:
            action = Gio.SimpleAction.new(name, None)
            action.connect("activate", callback)
            self.add_action(action)
            self._actions[name] = action

    @staticmethod
    def _header_button(icon_name: str, tooltip: str) -> Gtk.Button:
        button = Gtk.Button.new_from_icon_name(icon_name, Gtk.IconSize.BUTTON)
        button.set_tooltip_text(tooltip)
        button.set_focus_on_click(False)
        button.set_relief(Gtk.ReliefStyle.NONE)
        return button

    def _window_chip(self, icon_name, tooltip, callback, extra_class=None):
        button = Gtk.Button.new_from_icon_name(icon_name, Gtk.IconSize.BUTTON)
        button.set_tooltip_text(tooltip)
        button.set_focus_on_click(False)
        button.set_relief(Gtk.ReliefStyle.NONE)
        button.get_style_context().add_class("window-chip")
        if extra_class:
            button.get_style_context().add_class(extra_class)
        button.get_accessible().set_name(tooltip)
        button.connect("clicked", lambda *_: callback())
        return button

    def _toggle_maximize(self) -> None:
        if self.is_maximized():
            self.unmaximize()
        else:
            self.maximize()

    def _on_window_state_event(self, _window, event) -> bool:
        if event.changed_mask & Gdk.WindowState.MAXIMIZED:
            maximized = bool(event.new_window_state & Gdk.WindowState.MAXIMIZED)
            icon = "window-restore-symbolic" if maximized else "window-maximize-symbolic"
            label = "Restore" if maximized else "Maximize"
            try:
                self._max_button.set_image(
                    Gtk.Image.new_from_icon_name(icon, Gtk.IconSize.BUTTON)
                )
                self._max_button.set_tooltip_text(label)
                self._max_button.get_accessible().set_name(label)
            except Exception:
                pass
        return False

    def _build_header(self) -> None:
        header = Gtk.HeaderBar()
        # Window controls are custom flat buttons so the titlebar is visually
        # continuous with the editor (and stays readable in both themes).
        header.set_show_close_button(False)
        header.get_style_context().add_class("flat-header")
        self.header = header

        self.open_button = self._header_button("document-open-symbolic", "Open file (Ctrl+O)")
        self.open_button.get_accessible().set_name("Open file")
        self.open_button.connect("clicked", lambda *_: self.ask_open())
        header.pack_start(self.open_button)

        self.save_button = self._header_button("document-save-symbolic", "Save (Ctrl+S)")
        self.save_button.get_accessible().set_name("Save")
        self.save_button.connect("clicked", lambda *_: self.request_save())
        self.save_button.set_sensitive(False)
        header.pack_start(self.save_button)

        # Right side, packed right-to-left: window controls, menu, theme.
        controls = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=2)
        controls.get_style_context().add_class("window-controls")
        self._min_button = self._window_chip(
            "window-minimize-symbolic", "Minimize", self.iconify
        )
        controls.pack_start(self._min_button, False, False, 0)
        self._max_button = self._window_chip(
            "window-maximize-symbolic", "Maximize", self._toggle_maximize
        )
        controls.pack_start(self._max_button, False, False, 0)
        self._close_button = self._window_chip(
            "window-close-symbolic", "Close", self.close, extra_class="close-chip"
        )
        controls.pack_start(self._close_button, False, False, 0)
        header.pack_end(controls)
        self.connect("window-state-event", self._on_window_state_event)

        menu_button = Gtk.MenuButton()
        menu_button.set_image(
            Gtk.Image.new_from_icon_name("open-menu-symbolic", Gtk.IconSize.BUTTON)
        )
        menu_button.set_tooltip_text("Menu")
        menu_button.set_focus_on_click(False)
        menu_button.set_relief(Gtk.ReliefStyle.NONE)
        menu_button.set_popover(self._build_menu())
        menu_button.get_accessible().set_name("Menu")
        self.menu_button = menu_button
        header.pack_end(menu_button)

        self.theme_button = self._header_button(
            "weather-clear-night-symbolic", "Toggle light / dark theme (Ctrl+Shift+D)"
        )
        self.theme_button.get_accessible().set_name("Toggle theme")
        self.theme_button.connect("clicked", lambda *_: self._js_call("toggleTheme"))
        header.pack_end(self.theme_button)

        mode_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=0)
        mode_box.get_style_context().add_class("view-mode-group")
        mode_box.set_valign(Gtk.Align.CENTER)
        mode_box.set_margin_top(6)
        mode_box.set_margin_bottom(6)
        for mode, label, tooltip in (
            ("edit", "Edit", "Editor only (Ctrl+1)"),
            ("split", "Split", "Split view (Ctrl+2)"),
            ("preview", "Preview", "Preview only (Ctrl+3)"),
        ):
            button = Gtk.ToggleButton(label=label)
            button.get_style_context().add_class("view-mode")
            if mode == "edit":
                button.get_style_context().add_class("view-mode-first")
            elif mode == "preview":
                button.get_style_context().add_class("view-mode-last")
            button.set_tooltip_text(tooltip)
            button.set_focus_on_click(False)
            button.connect("clicked", self._on_mode_clicked, mode)
            mode_box.pack_start(button, False, False, 0)
            self.mode_buttons[mode] = button
        # The mode switch is the header bar's title: no filename/path chrome.
        header.set_custom_title(mode_box)
        self._sync_mode_buttons("split")
        for button in self.mode_buttons.values():
            button.set_sensitive(False)

        self.get_style_context().add_class("flat-window")
        self.set_titlebar(header)
        self._setup_chrome_css()
        self._apply_chrome_theme(self._system_theme)
        self._update_title()
        self._update_chrome_state()
        self._sync_theme_button(self._system_theme)

    def _build_menu(self) -> Gtk.Popover:
        popover = Gtk.Popover()
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        box.set_border_width(6)
        popover.add(box)

        def item(label: str, action: str) -> None:
            button = Gtk.ModelButton()
            button.set_property("text", label)
            button.set_property("action-name", "win." + action)
            button.connect(
                "clicked",
                lambda *_: (popover.popdown(), self._focus_web()),
            )
            box.pack_start(button, False, False, 0)

        def separator() -> None:
            sep = Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL)
            sep.set_margin_top(5)
            sep.set_margin_bottom(5)
            box.pack_start(sep, False, False, 0)

        item("New Document", "new")
        item("Open…", "open")
        item("Save", "save")
        item("Save As…", "save-as")
        separator()
        item("Reload from Disk", "reload")
        item("Export as HTML…", "export")
        separator()
        item("Fullscreen", "fullscreen")
        item("Keyboard Shortcuts", "shortcuts")
        separator()
        item("About Markdown Viewer", "about")
        box.show_all()
        return popover

    def _build_webview(self) -> None:
        self.webview = WebKit2.WebView()
        self.webview.set_hexpand(True)
        self.webview.set_vexpand(True)

        try:
            self.webview.get_context().set_cache_model(WebKit2.CacheModel.DOCUMENT_VIEWER)
        except Exception:
            pass

        settings = self.webview.get_settings()
        properties = {
            "allow-file-access-from-file-urls": True,
            "enable-html5-local-storage": True,
            "enable-smooth-scrolling": True,
            "enable-developer-extras": self._debug,
            "enable-write-console-messages-to-stdout": self._debug,
            "javascript-can-access-clipboard": True,
        }
        for name, value in properties.items():
            try:
                settings.set_property(name, value)
            except Exception:
                pass

        ucm = self.webview.get_user_content_manager()
        ucm.register_script_message_handler("bridge")
        ucm.connect("script-message-received::bridge", self._on_bridge_message)

        self.webview.connect("load-changed", self._on_load_changed)
        self.webview.connect("load-failed", self._on_load_failed)
        self.webview.connect("decide-policy", self._on_decide_policy)
        self.webview.connect("create", self._on_create)
        self.webview.connect("context-menu", self._on_context_menu)
        self.webview.drag_dest_add_uri_targets()
        self.webview.connect("drag-data-received", self._on_drag_data_received)

        self.webview.set_background_color(self._theme_rgba(self._system_theme))
        self.add(self.webview)
        self.webview.load_uri(INDEX_URI)

    # ------------------------------------------------------------------
    # Native actions
    # ------------------------------------------------------------------
    def _action_new(self, *_args) -> None:
        self.new_document()

    def _action_open(self, *_args) -> None:
        self.ask_open()

    def _action_save(self, *_args) -> None:
        self.request_save()

    def _action_save_as(self, *_args) -> None:
        self.request_save(save_as=True)

    def _action_reload(self, *_args) -> None:
        self.reload_from_disk(confirm=True)

    def _action_export(self, *_args) -> None:
        if self._has_doc:
            self._js_call("sendExport")

    def _action_fullscreen(self, *_args) -> None:
        if self.get_window() and self.get_window().get_state() & Gdk.WindowState.FULLSCREEN:
            self.unfullscreen()
        else:
            self.fullscreen()

    def _action_shortcuts(self, *_args) -> None:
        self._js_call("showShortcuts")

    def _action_about(self, *_args) -> None:
        dialog = Gtk.AboutDialog(transient_for=self, modal=True)
        dialog.set_program_name(APP_NAME)
        dialog.set_version(VERSION)
        dialog.set_comments(
            "A fast, native Markdown and CSV reader and editor with live "
            "Mermaid diagrams, LaTeX math, CSV tables and a split preview."
        )
        dialog.set_license_type(Gtk.License.MIT)
        dialog.set_authors(["Markdown Viewer contributors"])
        try:
            logo = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                str(ASSETS / "icon.svg"), 96, 96, True
            )
            dialog.set_logo(logo)
        except Exception:
            dialog.set_logo_icon_name("accessories-text-editor")
        dialog.set_destroy_with_parent(True)
        dialog.run()
        dialog.destroy()
        self._focus_web()

    def _action_close(self, *_args) -> None:
        self.close()

    # ------------------------------------------------------------------
    # Header / title / chrome
    # ------------------------------------------------------------------
    def _update_title(self) -> None:
        # The header bar is intentionally title-less (the view switch is its
        # custom title); the window title still names the document for the WM.
        if self._has_doc:
            name = os.path.basename(self.path) if self.path else "Untitled"
            mark = "• " if self.dirty else ""
            self.set_title(f"{mark}{name} — {APP_NAME}")
        else:
            self.set_title(APP_NAME)

    def _focus_web(self) -> None:
        try:
            self.webview.grab_focus()
        except Exception:
            pass

    def _update_chrome_state(self) -> None:
        enabled = self._has_doc
        for name in ("save", "save-as", "export"):
            self._actions[name].set_enabled(enabled)
        self._actions["reload"].set_enabled(enabled and bool(self.path))
        self.save_button.set_sensitive(enabled)
        for button in self.mode_buttons.values():
            button.set_sensitive(enabled)

    def _sync_mode_buttons(self, mode: str) -> None:
        if mode not in ("edit", "split", "preview"):
            mode = "split"
        # Gtk.ToggleButton emits ::clicked for programmatic set_active() in
        # GTK 3, so guard against re-entering the click handler.
        self._syncing_modes = True
        try:
            for name, button in self.mode_buttons.items():
                button.set_active(name == mode)
        finally:
            self._syncing_modes = False

    def _sync_theme_button(self, theme: str) -> None:
        if theme == "dark":
            icon = "weather-clear-symbolic"
            tooltip = "Switch to light theme (Ctrl+Shift+D)"
        else:
            icon = "weather-clear-night-symbolic"
            tooltip = "Switch to dark theme (Ctrl+Shift+D)"
        self.theme_button.set_image(Gtk.Image.new_from_icon_name(icon, Gtk.IconSize.BUTTON))
        self.theme_button.set_tooltip_text(tooltip)

    def _on_mode_clicked(self, button: Gtk.ToggleButton, mode: str) -> None:
        if self._syncing_modes:
            return
        if not button.get_active():
            self._syncing_modes = True
            try:
                button.set_active(True)
            finally:
                self._syncing_modes = False
        if not self._has_doc:
            return
        self._sync_mode_buttons(mode)
        self._js_call("setViewMode", {"mode": mode})

    @staticmethod
    def _detect_system_theme() -> str:
        settings = Gtk.Settings.get_default()
        if settings is None:
            return "light"
        try:
            if settings.props.gtk_application_prefer_dark_theme:
                return "dark"
            name = (settings.props.gtk_theme_name or "").lower()
            if "dark" in name:
                return "dark"
        except Exception:
            pass
        return "light"

    def _setup_chrome_css(self) -> None:
        screen = Gdk.Screen.get_default()
        if screen is None:
            return
        provider = Gtk.CssProvider()
        Gtk.StyleContext.add_provider_for_screen(
            screen, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )
        self._chrome_css = provider

    def _apply_chrome_theme(self, theme: str) -> None:
        if self._chrome_css is None:
            return
        palette = CHROME_PALETTES["dark" if theme == "dark" else "light"]
        try:
            css = CHROME_CSS.substitute(palette)
            self._chrome_css.load_from_data(css.encode("utf-8"))
        except Exception as error:
            print(f"mdview: could not apply chrome style: {error}", file=sys.stderr)

    def _apply_theme_to_window(self, theme: str) -> None:
        dark = theme == "dark"
        settings = Gtk.Settings.get_default()
        if settings is not None:
            try:
                if settings.props.gtk_application_prefer_dark_theme != dark:
                    settings.props.gtk_application_prefer_dark_theme = dark
            except Exception:
                pass
        try:
            self.webview.set_background_color(self._theme_rgba(theme))
        except Exception:
            pass
        self._apply_chrome_theme(theme)

    @staticmethod
    def _theme_rgba(theme: str) -> Gdk.RGBA:
        color = Gdk.RGBA()
        color.parse("#0e1116" if theme == "dark" else "#ffffff")
        return color

    # ------------------------------------------------------------------
    # Loading / document lifecycle
    # ------------------------------------------------------------------
    def _on_load_changed(self, webview, event) -> None:
        if event != WebKit2.LoadEvent.FINISHED:
            return
        uri = webview.get_uri() or ""
        if uri != INDEX_URI:
            # Same-document fragment navigation; the page is still ours.
            return
        self._initialized = True
        self._web_ready = True
        self.webview.grab_focus()
        self._send_init()
        if self._pending_path:
            path = self._pending_path
            self._pending_path = None
            self.open_path(path, confirm=False)

    def _on_load_failed(self, webview, event, failing_uri, error) -> bool:
        if failing_uri and failing_uri.startswith("file://"):
            self._show_error(
                "The interface could not be loaded",
                f"{failing_uri}\n\n{error.message if error else 'Unknown error'}",
            )
        return True

    def _send_init(self) -> None:
        self._js_call(
            "init",
            {
                "systemTheme": self._system_theme,
                "cwdHref": cwd_uri(),
                "recents": self._recent_files(),
                "version": VERSION,
            },
        )

    def _recent_files(self) -> list[dict[str, str]]:
        entries: list[dict[str, str]] = []
        seen: set[str] = set()
        try:
            manager = Gtk.RecentManager.get_default()
            items = sorted(
                manager.get_items(),
                key=lambda item: item.get_modified(),
                reverse=True,
            )
        except Exception:
            return entries
        for item in items:
            uri = item.get_uri()
            if not uri or not uri.startswith("file://"):
                continue
            path = uri_to_path(uri)
            if not path or path in seen or not os.path.isfile(path):
                continue
            if not is_supported(path):
                continue
            seen.add(path)
            entries.append(
                {
                    "path": path,
                    "name": os.path.basename(path),
                    "dir": os.path.dirname(path),
                }
            )
            if len(entries) >= 8:
                break
        return entries

    def _add_recent(self, path: str) -> None:
        try:
            Gtk.RecentManager.get_default().add_item(
                Gio.File.new_for_path(path).get_uri()
            )
        except Exception:
            pass

    def _document_payload(self, text: str, preserve: bool = False) -> dict:
        if self.path:
            name = os.path.basename(self.path)
            base = dir_uri(self.path)
        else:
            name = "Untitled"
            base = cwd_uri()
        return {
            "path": self.path,
            "name": name,
            "baseHref": base,
            "content": text,
            "preserve": preserve,
            "kind": document_kind(self.path),
        }

    def _send_document(self, text: str, preserve: bool = False) -> None:
        self._js_call("loadDocument", self._document_payload(text, preserve))

    def open_path(self, path: str, confirm: bool = True) -> None:
        path = normalize_path(path)
        if not os.path.isfile(path):
            self._toast(f"File not found: {path}", "error")
            return
        if not self._web_ready:
            self._pending_path = path
            return
        if self._busy():
            return
        if confirm and self.dirty:
            self._confirm_replace(
                "opening another file", lambda: self._load_path(path)
            )
            return
        self._load_path(path)

    def _read_normalized(self, path: str) -> tuple[str, str, bool]:
        raw, replaced = read_text(path)
        text, eol = normalize_newlines(raw)
        return text, eol, replaced

    def _load_path(self, path: str) -> None:
        try:
            text, eol, replaced = self._read_normalized(path)
        except OSError as error:
            self._toast(f"Could not open file: {error.strerror or error}", "error")
            return

        self.path = path
        self._eol = eol
        self.saved_text = text
        self.dirty = False
        self._has_doc = True
        self._pending_path = None
        self._missing_notified = False
        self._external_seen = None
        self._update_title()
        self._update_chrome_state()
        self._watch(path)
        self._send_document(text, preserve=False)
        self._add_recent(path)
        if replaced:
            self._toast(
                "This file is not valid UTF-8; replacement characters were used",
                "error",
            )

    def new_document(self) -> None:
        if not self._web_ready or self._busy():
            return

        def proceed() -> None:
            self.path = None
            self.saved_text = ""
            self._eol = "\n"
            self.dirty = False
            self._has_doc = True
            self._missing_notified = False
            self._external_seen = None
            self._unwatch()
            self._update_title()
            self._update_chrome_state()
            self._send_document("", preserve=False)

        if self.dirty:
            self._confirm_replace("starting a new document", proceed)
        else:
            proceed()

    # ------------------------------------------------------------------
    # Saving
    # ------------------------------------------------------------------
    def request_save(self, save_as: bool = False, then=None) -> None:
        if not self._web_ready or not self._has_doc:
            if then:
                then(False)
            return
        if self._saving or self._dialog is not None:
            return

        self._saving = True

        def content_received(raw):
            if raw is None:
                self._finish_save(False, then)
                self._toast("Could not read the editor content", "error")
                return
            try:
                data = json.loads(raw)
                text = data.get("text", "")
                rev = data.get("rev")
            except (ValueError, TypeError):
                self._finish_save(False, then)
                self._toast("Could not read the editor content", "error")
                return

            if save_as or not self.path:
                self._ask_save_path(text, rev, then)
            else:
                self._write_and_finish(self.path, text, rev, then)

        self._eval_js("window.mdtool.getContent(true)", content_received)

    def _ask_save_path(self, text: str, rev, then) -> None:
        title = "Save Markdown File"
        chooser = Gtk.FileChooserNative.new(
            title, self, Gtk.FileChooserAction.SAVE, "Save", "Cancel"
        )
        chooser.set_modal(True)
        chooser.set_do_overwrite_confirmation(True)
        self._install_filters(chooser)
        if self.path:
            chooser.set_current_folder(os.path.dirname(self.path))
            chooser.set_current_name(os.path.basename(self.path))
        else:
            chooser.set_current_folder(os.getcwd())
            chooser.set_current_name("Untitled.md")
        self._dialog = chooser

        def on_response(dialog, response):
            self._dialog = None
            path = dialog.get_filename() if response == Gtk.ResponseType.ACCEPT else None
            dialog.destroy()
            self._focus_web()
            if not path:
                self._finish_save(False, then)
                return
            if not Path(path).suffix:
                suffix = Path(self.path).suffix if self.path else ".md"
                path += suffix or ".md"
            self._write_and_finish(path, text, rev, then)

        chooser.connect("response", on_response)
        chooser.show()

    def _write_and_finish(self, path: str, text: str, rev, then) -> None:
        path = normalize_path(path)
        disk_text = text if self._eol == "\n" else text.replace("\n", self._eol)
        try:
            write_text(path, disk_text)
        except OSError as error:
            self._finish_save(False, then)
            self._show_error("Could not save the file", str(error))
            return

        self.path = path
        self.saved_text = text
        self.dirty = False
        self._has_doc = True
        self._missing_notified = False
        self._external_seen = None
        self._update_title()
        self._update_chrome_state()
        self._watch(path)
        self._add_recent(path)

        self._js_call(
            "markSaved",
            {
                "rev": rev,
                "path": path,
                "name": os.path.basename(path),
                "baseHref": dir_uri(path),
                "kind": document_kind(path),
            },
        )
        self._toast(f"Saved {os.path.basename(path)}", "success")
        self._finish_save(True, then)

    def _finish_save(self, ok: bool, then) -> None:
        self._saving = False
        if then:
            then(ok)

    def _install_filters(self, chooser) -> None:
        supported = Gtk.FileFilter()
        supported.set_name("Markdown and CSV files")
        for pattern in (
            "*.md", "*.markdown", "*.mdown", "*.mkd", "*.mdx", "*.txt",
            "*.csv", "*.tsv", "*.tab",
        ):
            supported.add_pattern(pattern)
        chooser.add_filter(supported)

        markdown = Gtk.FileFilter()
        markdown.set_name("Markdown files")
        for pattern in ("*.md", "*.markdown", "*.mdown", "*.mkd", "*.mdx", "*.txt"):
            markdown.add_pattern(pattern)
        chooser.add_filter(markdown)

        csv_filter = Gtk.FileFilter()
        csv_filter.set_name("CSV and TSV files")
        for pattern in ("*.csv", "*.tsv", "*.tab"):
            csv_filter.add_pattern(pattern)
        chooser.add_filter(csv_filter)

        everything = Gtk.FileFilter()
        everything.set_name("All files")
        everything.add_pattern("*")
        chooser.add_filter(everything)

    # ------------------------------------------------------------------
    # Reload / external changes
    # ------------------------------------------------------------------
    def reload_from_disk(self, confirm: bool = True) -> None:
        if not self.path or self._busy() or not self._web_ready:
            return

        def do_reload() -> None:
            assert self.path
            try:
                text, eol, replaced = self._read_normalized(self.path)
            except OSError as error:
                self._toast(f"Could not reload file: {error.strerror or error}", "error")
                return
            self._eol = eol
            self.saved_text = text
            self.dirty = False
            self._has_doc = True
            self._missing_notified = False
            self._external_seen = None
            self._update_title()
            self._update_chrome_state()
            self._send_document(text, preserve=True)
            self._watch(self.path)
            self._toast("Reloaded from disk")
            if replaced:
                self._toast(
                    "The file is not valid UTF-8; replacement characters were used",
                    "error",
                )

        if confirm and self.dirty:
            self._confirm_replace("reloading from disk", do_reload)
        else:
            do_reload()

    def _watch(self, path: str | None) -> None:
        self._unwatch()
        if not path:
            return
        try:
            monitor = Gio.File.new_for_path(path).monitor_file(
                Gio.FileMonitorFlags.WATCH_MOVES, None
            )
        except GLib.Error:
            return
        self._monitor = monitor
        monitor.connect("changed", self._on_file_changed)

    def _unwatch(self) -> None:
        if self._monitor_timer:
            try:
                GLib.source_remove(self._monitor_timer)
            except Exception:
                pass
            self._monitor_timer = 0
        if self._monitor is not None:
            try:
                self._monitor.cancel()
            except Exception:
                pass
            self._monitor = None

    def _on_file_changed(self, monitor, file, other_file, event_type) -> None:
        if self._monitor_timer:
            try:
                GLib.source_remove(self._monitor_timer)
            except Exception:
                pass
        self._monitor_timer = GLib.timeout_add(350, self._check_disk)

    def _check_disk(self) -> bool:
        self._monitor_timer = 0
        if self._saving or not self._has_doc or not self.path:
            return False

        if not os.path.exists(self.path):
            if not self._missing_notified:
                self._missing_notified = True
                self._toast("The file was removed from disk", "error")
            return False

        self._missing_notified = False
        try:
            text, eol, _ = self._read_normalized(self.path)
        except OSError:
            return False
        self._eol = eol
        if text == self.saved_text:
            self._external_seen = None
            return False

        if self.dirty:
            if text != self._external_seen:
                self._external_seen = text
                self._js_call("externalChange", {"name": os.path.basename(self.path)})
            self._watch(self.path)
        else:
            self._external_seen = None
            self.saved_text = text
            self._send_document(text, preserve=True)
            self._toast("Reloaded changes from disk")
            self._watch(self.path)
        return False

    # ------------------------------------------------------------------
    # Dialogs
    # ------------------------------------------------------------------
    def _busy(self) -> bool:
        return self._saving or self._dialog is not None or self._prompting or self._closing

    def ask_open(self) -> None:
        if not self._web_ready or self._busy():
            return
        chooser = Gtk.FileChooserNative.new(
            "Open File", self, Gtk.FileChooserAction.OPEN, "Open", "Cancel"
        )
        chooser.set_modal(True)
        self._install_filters(chooser)
        if self.path:
            chooser.set_current_folder(os.path.dirname(self.path))
        self._dialog = chooser

        def on_response(dialog, response):
            self._dialog = None
            path = dialog.get_filename() if response == Gtk.ResponseType.ACCEPT else None
            dialog.destroy()
            self._focus_web()
            if path:
                self.open_path(path)

        chooser.connect("response", on_response)
        chooser.show()

    def _confirm_replace(self, description: str, on_proceed) -> None:
        if self._prompting:
            return
        name = os.path.basename(self.path) if self.path else "Untitled"
        self._prompting = True
        dialog = Gtk.MessageDialog(
            transient_for=self,
            flags=0,
            message_type=Gtk.MessageType.QUESTION,
            buttons=Gtk.ButtonsType.NONE,
            text=f"Save changes to “{name}”?",
        )
        dialog.set_modal(True)
        dialog.format_secondary_text(
            f"Your changes will be lost if you don’t save them before {description}."
        )
        dialog.add_button("Cancel", Gtk.ResponseType.CANCEL)
        dialog.add_button("Discard Changes", Gtk.ResponseType.REJECT)
        dialog.add_button("Save", Gtk.ResponseType.ACCEPT)
        dialog.set_default_response(Gtk.ResponseType.ACCEPT)

        def on_response(d, response):
            self._prompting = False
            d.destroy()
            self._focus_web()
            if response == Gtk.ResponseType.REJECT:
                on_proceed()
            elif response == Gtk.ResponseType.ACCEPT:
                self.request_save(then=lambda ok: on_proceed() if ok else None)

        dialog.connect("response", on_response)
        dialog.show()

    def _on_delete_event(self, *_args) -> bool:
        if self._force_close:
            return False
        if self._closing:
            return True
        if self._saving or self._dialog is not None or self._prompting:
            return True
        if not self.dirty:
            return False

        self._closing = True
        name = os.path.basename(self.path) if self.path else "Untitled"
        dialog = Gtk.MessageDialog(
            transient_for=self,
            flags=0,
            message_type=Gtk.MessageType.QUESTION,
            buttons=Gtk.ButtonsType.NONE,
            text=f"Save changes to “{name}” before closing?",
        )
        dialog.set_modal(True)
        dialog.format_secondary_text(
            "Your changes will be lost if you don’t save them."
        )
        dialog.add_button("Cancel", Gtk.ResponseType.CANCEL)
        dialog.add_button("Discard Changes", Gtk.ResponseType.REJECT)
        dialog.add_button("Save", Gtk.ResponseType.ACCEPT)
        dialog.set_default_response(Gtk.ResponseType.ACCEPT)

        def on_response(d, response):
            self._prompting = False
            d.destroy()
            self._focus_web()
            if response == Gtk.ResponseType.REJECT:
                self._force_close = True
                self.destroy()
            elif response == Gtk.ResponseType.ACCEPT:
                self.request_save(then=self._close_after_save)
            else:
                # Cancel, window-close (DELETE_EVENT) or any other dismissal.
                self._closing = False

        self._prompting = True
        dialog.connect("response", on_response)
        dialog.show()
        return True

    def _close_after_save(self, ok: bool) -> None:
        if ok:
            self._force_close = True
            self.destroy()
        else:
            self._closing = False
            self._focus_web()

    def _show_error(self, title: str, detail: str) -> None:
        dialog = Gtk.MessageDialog(
            transient_for=self,
            flags=0,
            message_type=Gtk.MessageType.ERROR,
            buttons=Gtk.ButtonsType.CLOSE,
            text=title,
        )
        dialog.set_modal(True)
        dialog.format_secondary_text(detail)
        dialog.run()
        dialog.destroy()
        self._focus_web()

    # ------------------------------------------------------------------
    # Export
    # ------------------------------------------------------------------
    def _handle_export_data(self, payload: dict) -> None:
        if not self._has_doc or self._busy():
            return
        try:
            document = build_export(
                payload.get("html") or "",
                payload.get("title") or "Untitled",
                bool(payload.get("hasMath")),
                bool(payload.get("hasCode")),
                payload.get("theme") or "light",
            )
        except Exception as error:
            self._toast(f"Could not build the export: {error}", "error")
            return

        chooser = Gtk.FileChooserNative.new(
            "Export as HTML", self, Gtk.FileChooserAction.SAVE, "Export", "Cancel"
        )
        chooser.set_modal(True)
        chooser.set_do_overwrite_confirmation(True)
        html_filter = Gtk.FileFilter()
        html_filter.set_name("HTML files")
        html_filter.add_pattern("*.html")
        html_filter.add_pattern("*.htm")
        chooser.add_filter(html_filter)
        all_filter = Gtk.FileFilter()
        all_filter.set_name("All files")
        all_filter.add_pattern("*")
        chooser.add_filter(all_filter)

        if self.path:
            chooser.set_current_folder(os.path.dirname(self.path))
            chooser.set_current_name(Path(self.path).stem + ".html")
        else:
            chooser.set_current_folder(os.getcwd())
            chooser.set_current_name("Untitled.html")
        self._dialog = chooser

        def on_response(dialog, response):
            self._dialog = None
            path = dialog.get_filename() if response == Gtk.ResponseType.ACCEPT else None
            dialog.destroy()
            self._focus_web()
            if not path:
                return
            if not Path(path).suffix:
                path += ".html"
            try:
                write_text(path, document)
            except OSError as error:
                self._show_error("Could not export the file", str(error))
                return
            self._toast(f"Exported {os.path.basename(path)}", "success")

        chooser.connect("response", on_response)
        chooser.show()

    # ------------------------------------------------------------------
    # WebKit policy / links
    # ------------------------------------------------------------------
    def _on_decide_policy(self, webview, decision, decision_type) -> bool:
        if decision_type != WebKit2.PolicyDecisionType.NAVIGATION_ACTION:
            return False

        action = decision.get_navigation_action()
        request = action.get_request()
        uri = request.get_uri() or ""
        base = uri.split("#", 1)[0]

        if uri == INDEX_URI:
            # Block reloads of the UI itself (they would lose the document).
            if self._initialized:
                decision.ignore()
                return True
            return False
        if uri.startswith(INDEX_URI + "#"):
            return False

        decision.ignore()
        if base.startswith("file://"):
            path = uri_to_path(uri)
            if path:
                if is_supported(path):
                    self.open_path(path)
                else:
                    self._open_external(uri)
        elif urlparse(base).scheme in ("http", "https", "mailto"):
            self._open_external(uri)
        return True

    def _on_create(self, webview, navigation_action):
        request = navigation_action.get_request()
        uri = request.get_uri() or ""
        # Open new-window requests in the app (local documents) or externally.
        if uri.startswith("file://"):
            path = uri_to_path(uri)
            if path and is_supported(path):
                self.open_path(path)
            else:
                self._open_external(uri)
        elif urlparse(uri).scheme in ("http", "https", "mailto"):
            self._open_external(uri)
        return None

    def _on_context_menu(self, webview, menu, event, hit_test) -> bool:
        # WebKit's stock menu offers "Reload", which would reload the shell UI
        # and throw away the current document. Strip the risky entries.
        blocked = {
            WebKit2.ContextMenuAction.RELOAD,
            WebKit2.ContextMenuAction.STOP,
            WebKit2.ContextMenuAction.GO_BACK,
            WebKit2.ContextMenuAction.GO_FORWARD,
            WebKit2.ContextMenuAction.OPEN_LINK_IN_NEW_WINDOW,
            WebKit2.ContextMenuAction.OPEN_FRAME_IN_NEW_WINDOW,
            WebKit2.ContextMenuAction.OPEN_IMAGE_IN_NEW_WINDOW,
        }
        try:
            for item in list(menu.get_items()):
                try:
                    if item.get_stock_action() in blocked:
                        menu.remove(item)
                except Exception:
                    pass
        except Exception:
            pass
        return False

    def _on_drag_data_received(self, widget, context, x, y, data, info, time):
        try:
            uris = data.get_uris()
        except Exception:
            uris = []
        paths = []
        for uri in uris or []:
            path = uri_to_path(uri)
            if path and os.path.isfile(path) and is_supported(path):
                paths.append(path)
        if not paths:
            return False

        Gtk.drag_finish(context, True, False, time)
        self._pending_drop = paths[0]
        GLib.idle_add(self._open_pending_drop)
        # Keep WebKit from also treating the file drop as a navigation.
        try:
            GObject.signal_stop_emission_by_name(widget, "drag-data-received")
        except Exception:
            pass
        return True

    def _open_pending_drop(self):
        path = self._pending_drop
        self._pending_drop = None
        if path:
            self.open_path(path)
        return False

    def _open_external(self, uri: str) -> None:
        scheme = urlparse(uri).scheme.lower()
        if scheme not in ("http", "https", "mailto", "file"):
            return
        try:
            Gio.AppInfo.launch_default_for_uri(uri, None)
        except GLib.Error as error:
            self._toast(f"Could not open link: {error.message}", "error")

    # ------------------------------------------------------------------
    # Bridge
    # ------------------------------------------------------------------
    def _on_bridge_message(self, manager, message) -> None:
        try:
            raw = message.get_js_value().to_json(0)
            payload = json.loads(raw)
        except Exception:
            return
        if not isinstance(payload, dict):
            return
        kind = payload.get("type")

        if kind == "changed":
            dirty = bool(payload.get("dirty"))
            if dirty != self.dirty:
                self.dirty = dirty
                self._update_title()
        elif kind == "ui-state":
            mode = payload.get("mode")
            if mode:
                self._sync_mode_buttons(mode)
            theme = payload.get("theme")
            if theme in ("light", "dark"):
                self._sync_theme_button(theme)
                self._apply_theme_to_window(theme)
            has_doc = bool(payload.get("hasDoc"))
            if has_doc != self._has_doc:
                self._has_doc = has_doc
                self._update_chrome_state()
        elif kind == "save-request":
            self.request_save()
        elif kind == "save-as-request":
            self.request_save(save_as=True)
        elif kind == "open-request":
            self.ask_open()
        elif kind == "new-request":
            self.new_document()
        elif kind == "reload-request":
            self.reload_from_disk(confirm=True)
        elif kind == "close-request" or kind == "quit-request":
            self.close()
        elif kind == "open-path":
            value = payload.get("uri") or payload.get("path")
            path = uri_to_path(value) if value else None
            if path:
                self.open_path(path)
        elif kind == "open-external":
            uri = payload.get("uri")
            if uri:
                self._open_external(uri)
        elif kind == "zoom":
            try:
                level = float(payload.get("level", 1.0))
            except (TypeError, ValueError):
                return
            try:
                self.webview.set_zoom_level(max(0.5, min(3.0, level)))
            except Exception:
                pass
        elif kind == "export-data":
            self._handle_export_data(payload)

    # ------------------------------------------------------------------
    # JS evaluation helpers
    # ------------------------------------------------------------------
    def _js_call(self, function: str, payload=None) -> None:
        if payload is None:
            script = f"window.mdtool.{function}();"
        else:
            encoded = json.dumps(payload, ensure_ascii=False)
            script = f"window.mdtool.{function}({encoded});"
        self._eval_js(script)

    def _eval_js(self, script: str, callback=None) -> None:
        if not self._web_ready or not hasattr(self, "webview"):
            if callback:
                callback(None)
            return
        try:
            if hasattr(self.webview, "evaluate_javascript"):
                self.webview.evaluate_javascript(
                    script, -1, None, None, None, self._on_eval_done, callback
                )
            else:  # older WebKit2GTK
                self.webview.run_javascript(
                    script, None, self._on_run_js_done, callback
                )
        except Exception as error:
            print(f"mdview: JS evaluation failed: {error}", file=sys.stderr)
            if callback:
                callback(None)

    @staticmethod
    def _on_eval_done(view, result, callback) -> None:
        value = None
        try:
            js_value = view.evaluate_javascript_finish(result)
            if js_value is not None:
                value = js_value.to_string()
                if value == "undefined":
                    value = None
        except Exception:
            value = None
        if callable(callback):
            callback(value)

    @staticmethod
    def _on_run_js_done(view, result, callback) -> None:
        value = None
        try:
            js_result = view.run_javascript_finish(result)
            value = js_result.get_js_value().to_string()
            if value == "undefined":
                value = None
        except Exception:
            value = None
        if callable(callback):
            callback(value)

    def _toast(self, text: str, kind: str = "") -> None:
        if self._web_ready:
            self._js_call("toast", {"text": text, "kind": kind})
        else:
            print(f"mdview: {text}", file=sys.stderr)

    # ------------------------------------------------------------------
    # Cleanup
    # ------------------------------------------------------------------
    def _on_destroy(self, *_args) -> None:
        self._unwatch()
        self._web_ready = False
