"""Gtk.Application entry point."""

from __future__ import annotations

import os
import sys

import gi

gi.require_version("WebKit2", "4.1")
gi.require_version("Gtk", "3.0")

from gi.repository import Gio, GLib, Gtk  # noqa: E402

from . import APP_ID, APP_NAME, VERSION  # noqa: E402
from .window import ASSETS, MainWindow  # noqa: E402


class Application(Gtk.Application):
    __gtype_name__ = "MdviewApplication"

    def __init__(self):
        super().__init__(
            application_id=APP_ID,
            flags=Gio.ApplicationFlags.HANDLES_OPEN,
        )
        self._window: MainWindow | None = None
        self._debug = os.environ.get("MDVIEW_DEBUG", "") not in ("", "0")

        self.add_main_option(
            "version",
            0,
            GLib.OptionFlags.NONE,
            GLib.OptionArg.NONE,
            "Print the version and exit",
            None,
        )

    def do_startup(self) -> None:
        Gtk.Application.do_startup(self)
        GLib.set_application_name(APP_NAME)
        GLib.set_prgname("mdview")

        try:
            Gtk.Window.set_default_icon_from_file(str(ASSETS / "icon.svg"))
        except Exception:
            pass

        self.set_accels_for_action("win.fullscreen", ["F11"])

    def do_handle_local_options(self, options) -> int:
        if options.contains("version"):
            print(f"mdview {VERSION}")
            return 0
        return -1

    def do_activate(self) -> None:
        window = self._ensure_window()
        window.present()

    def do_open(self, files, n_files, hint) -> None:
        window = self._ensure_window()
        window.present()
        for file in files[:1]:
            path = file.get_path()
            if path:
                window.open_path(path)
            else:
                window._toast("Only local files can be opened", "error")

    def _ensure_window(self) -> MainWindow:
        if self._window is None:
            window = MainWindow(self, debug=self._debug)
            window.connect("destroy", self._on_window_destroy)
            window.show_all()
            self._window = window
        return self._window

    def _on_window_destroy(self, _window) -> None:
        self._window = None


def main(argv=None) -> int:
    GLib.set_prgname("mdview")
    app = Application()
    return app.run(argv if argv is not None else sys.argv)
