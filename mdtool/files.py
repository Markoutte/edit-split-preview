"""Small file helpers shared by the window and the exporter."""

from __future__ import annotations

import codecs
import os
import pathlib
import stat
import tempfile
import urllib.parse


def normalize_path(path: str) -> str:
    return os.path.abspath(os.path.expanduser(path))


def decode_bytes(data: bytes) -> tuple[str, bool]:
    """Decode file bytes, tolerating BOMs and non-UTF-8 files.

    Returns (text, had_replacement_characters).
    """
    if data.startswith(codecs.BOM_UTF8):
        return data.decode("utf-8-sig"), False
    if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return data.decode("utf-16"), False
    try:
        return data.decode("utf-8"), False
    except UnicodeDecodeError:
        return data.decode("utf-8", "replace"), True


def read_text(path: str) -> tuple[str, bool]:
    with open(path, "rb") as handle:
        return decode_bytes(handle.read())


def write_text(path: str, text: str) -> None:
    """Atomically write UTF-8 text, preserving the mode of existing files."""
    target = pathlib.Path(path)
    fd, tmp_path = tempfile.mkstemp(
        prefix=".mdview-", suffix=".tmp", dir=str(target.parent)
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(text.encode("utf-8"))
        try:
            if target.exists():
                os.chmod(tmp_path, stat.S_IMODE(target.stat().st_mode))
        except OSError:
            pass
        os.replace(tmp_path, target)
    finally:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass


def normalize_newlines(text: str) -> tuple[str, str]:
    """Normalize to LF for the editor, remembering the original style."""
    if "\r\n" in text:
        return text.replace("\r\n", "\n"), "\r\n"
    if "\r" in text:
        return text.replace("\r", "\n"), "\r"
    return text, "\n"


def dir_uri(path: str) -> str:
    """Return a trailing-slash file URI for the directory containing *path*."""
    directory = pathlib.Path(path).parent
    return directory.as_uri().rstrip("/") + "/"


def cwd_uri() -> str:
    return pathlib.Path(os.getcwd()).as_uri().rstrip("/") + "/"


def uri_to_path(value: str) -> str | None:
    """Accept a plain path or a file:// URI and return a local path."""
    if not value:
        return None
    if value.startswith("file://"):
        parsed = urllib.parse.urlparse(value)
        return urllib.parse.unquote(parsed.path)
    return value
