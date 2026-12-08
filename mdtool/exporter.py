"""Build a self-contained HTML file from rendered preview markup.

The preview has already been sanitized by DOMPurify in the webview. Mermaid is
inlined as SVG and KaTeX is inlined as HTML, so the export needs no JavaScript.
KaTeX's woff2 fonts are embedded as data URIs, making the file work offline.
"""

from __future__ import annotations

import base64
import html
import mimetypes
import re
import urllib.parse
from pathlib import Path

ASSETS = Path(__file__).resolve().parent.parent / "assets"
VENDOR = ASSETS / "vendor"

_font_cache: dict[str, str] = {}
_font_url_re = re.compile(r"url\(fonts/([A-Za-z0-9._-]+\.woff2)\)")
_img_src_re = re.compile(r'(<img\b[^>]*?\bsrc=")([^"]*)(")', re.IGNORECASE)
MAX_EMBEDDED_IMAGE = 8 * 1024 * 1024


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def _inline_katex_fonts(css: str) -> str:
    def replace(match: re.Match[str]) -> str:
        name = match.group(1)
        cached = _font_cache.get(name)
        if cached is None:
            font_file = VENDOR / "katex" / "fonts" / name
            try:
                cached = base64.b64encode(font_file.read_bytes()).decode("ascii")
            except OSError:
                return match.group(0)
            _font_cache[name] = cached
        return "url(data:font/woff2;base64,%s)" % cached

    return _font_url_re.sub(replace, css)


def _embed_image(src: str, base_dir: Path) -> str:
    """Turn local image references into data URIs so the export is portable."""
    try:
        parsed = urllib.parse.urlparse(src)
    except ValueError:
        return src
    scheme = parsed.scheme.lower()
    if scheme in ("data", "http", "https"):
        return src
    if scheme == "file":
        path = Path(urllib.parse.unquote(parsed.path))
    elif scheme == "":
        path = Path(urllib.parse.unquote(parsed.path or src))
        if not path.is_absolute():
            path = base_dir / path
    else:
        return src
    try:
        if not path.is_file() or path.stat().st_size > MAX_EMBEDDED_IMAGE:
            return src
        data = path.read_bytes()
    except OSError:
        return src
    mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{mime};base64,{encoded}"


def build_export(
    content_html: str,
    title: str,
    has_math: bool,
    has_code: bool,
    theme: str,
    source_path: str = "",
) -> str:
    theme = "dark" if theme == "dark" else "light"
    base_dir = Path(source_path).parent if source_path else Path.cwd()
    content_html = _img_src_re.sub(
        lambda match: match.group(1) + _embed_image(match.group(2), base_dir) + match.group(3),
        content_html,
    )

    styles = [
        _read(ASSETS / "styles.css"),
        _read(ASSETS / "export.css"),
    ]

    if has_code:
        code_theme = "github-dark" if theme == "dark" else "github"
        styles.insert(0, _read(VENDOR / "hljs" / f"{code_theme}.min.css"))
    if has_math:
        katex_css = _read(VENDOR / "katex" / "katex.min.css")
        styles.insert(0, _inline_katex_fonts(katex_css))

    safe_title = html.escape(title or "Untitled")
    body = "\n".join(
        [
            "<!doctype html>",
            '<html lang="en" data-theme="%s">' % theme,
            "<head>",
            '<meta charset="utf-8">',
            '<meta name="viewport" content="width=device-width, initial-scale=1">',
            '<meta name="generator" content="Markdown Viewer">',
            "<title>%s</title>" % safe_title,
            "<style>",
            "\n".join(styles),
            "</style>",
            "</head>",
            '<body class="export">',
            '<article class="markdown-body export-wrap">',
            content_html,
            "</article>",
            "</body>",
            "</html>",
        ]
    )
    return body
