#!/usr/bin/env python3
"""Generate the macOS application icon.

The macOS icon uses Apple's app-icon grid: a 1024x1024 transparent canvas with
an 824x824 rounded-squircle tile inset by 100 px, a soft drop shadow, a subtle
gradient and a light highlight. The Markdown page and mark are drawn inside it.

This is a developer tool only; it needs Pillow and numpy and must run on macOS
for `iconutil`. It writes assets/icon-1024.png and assets/icon.icns.

    python3 tools/make-macos-icon.py
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"

CANVAS = 2048  # drawn at 2x and downsampled for smooth edges
OUTPUT = 1024
TILE = (200, 200, 1848, 1848)  # 824 pt tile at 1024, doubled

PAGE_BOX = (594, 450, 1454, 1510)
PAGE_RADIUS = 84
INK = (31, 111, 208, 255)
SOFT_INK = (169, 203, 244, 255)


def squircle_mask(size: int, box: tuple[int, int, int, int], exponent: float = 5.0) -> Image.Image:
    """Continuous-corner (superellipse) tile mask, close to Apple's shape."""
    x0, y0, x1, y1 = box
    width = x1 - x0
    height = y1 - y0
    cx = x0 + width / 2.0
    cy = y0 + height / 2.0
    yy, xx = np.mgrid[y0:y1, x0:x1]
    nx = (xx + 0.5 - cx) / (width / 2.0)
    ny = (yy + 0.5 - cy) / (height / 2.0)
    inside = (np.abs(nx) ** exponent + np.abs(ny) ** exponent) <= 1.0
    alpha = np.zeros((size, size), dtype=np.uint8)
    alpha[y0:y1, x0:x1] = inside.astype(np.uint8) * 255
    return Image.fromarray(alpha, "L")


def rounded_mask(size: int, box: tuple[int, int, int, int], radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle(box, radius=radius, fill=255)
    return mask


def vertical_gradient(size: int, box: tuple[int, int, int, int], top, bottom) -> Image.Image:
    x0, y0, x1, y1 = box
    height = y1 - y0
    ramp = np.zeros((height, 1, 4), dtype=np.uint8)
    for channel in range(3):
        ramp[:, 0, channel] = np.linspace(top[channel], bottom[channel], height).astype(np.uint8)
    ramp[:, 0, 3] = 255
    column = Image.fromarray(ramp, "RGBA")
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    image.paste(column.resize((x1 - x0, height), Image.BILINEAR), (x0, y0))
    return image


def add_layer(base: Image.Image, layer: Image.Image, offset=(0, 0)) -> Image.Image:
    shifted = Image.new("RGBA", base.size, (0, 0, 0, 0))
    shifted.paste(layer, offset, layer)
    return Image.alpha_composite(base, shifted)


def round_line(draw: ImageDraw.ImageDraw, points, fill, width: int) -> None:
    draw.line(points, fill=fill, width=width, joint="curve")
    radius = width / 2.0
    for x, y in points:
        draw.ellipse([x - radius, y - radius, x + radius, y + radius], fill=fill)


def main() -> None:
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    mask = squircle_mask(CANVAS, TILE)

    # Soft ambient shadow under the tile.
    shadow_alpha = mask.filter(ImageFilter.GaussianBlur(30)).point(lambda value: int(value * 0.32))
    shadow = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 255))
    shadow.putalpha(shadow_alpha)
    canvas = add_layer(canvas, shadow, (0, 16))

    # Blue gradient tile.
    tile = vertical_gradient(CANVAS, TILE, (88, 166, 250), (43, 108, 213))
    tile.putalpha(mask)
    canvas = add_layer(canvas, tile)

    # Soft top highlight.
    highlight = np.zeros((CANVAS, CANVAS), dtype=np.float32)
    x0, y0, x1, y1 = TILE
    rows = np.arange(y0, y1)
    strength = np.clip(1.0 - (rows - y0) / ((y1 - y0) * 0.55), 0.0, 1.0) * 62.0
    highlight[y0:y1, x0:x1] = strength[:, None]
    highlight = (highlight * (np.asarray(mask, dtype=np.float32) / 255.0)).astype(np.uint8)
    highlight_layer = Image.new("RGBA", (CANVAS, CANVAS), (255, 255, 255, 255))
    highlight_layer.putalpha(Image.fromarray(highlight, "L"))
    canvas = Image.alpha_composite(canvas, highlight_layer)

    # Thin inner border.
    eroded = mask.filter(ImageFilter.MinFilter(7))
    border = ImageChops.subtract(mask, eroded).point(lambda value: int(value * 0.35))
    border_layer = Image.new("RGBA", (CANVAS, CANVAS), (255, 255, 255, 255))
    border_layer.putalpha(border)
    canvas = Image.alpha_composite(canvas, border_layer)

    # Page shadow.
    page_mask = rounded_mask(CANVAS, PAGE_BOX, PAGE_RADIUS)
    page_shadow_alpha = page_mask.filter(ImageFilter.GaussianBlur(24)).point(
        lambda value: int(value * 0.30)
    )
    page_shadow = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 255))
    page_shadow.putalpha(page_shadow_alpha)
    canvas = add_layer(canvas, page_shadow, (0, 18))

    # White page with a barely-there gradient.
    page = vertical_gradient(CANVAS, PAGE_BOX, (255, 255, 255), (242, 246, 252))
    page.putalpha(page_mask)
    canvas = add_layer(canvas, page)

    # Markdown mark: M, down arrow, underline.
    draw = ImageDraw.Draw(canvas)
    stroke = 80
    round_line(draw, [(766, 1192), (766, 810), (894, 958), (1024, 810), (1024, 1192)], INK, stroke)
    round_line(draw, [(1196, 810), (1196, 1124)], INK, stroke)
    round_line(draw, [(1120, 1048), (1196, 1124), (1272, 1048)], INK, stroke)
    round_line(draw, [(1110, 1266), (1350, 1266)], SOFT_INK, 62)

    icon = canvas.resize((OUTPUT, OUTPUT), Image.LANCZOS)
    ASSETS.mkdir(parents=True, exist_ok=True)
    icon.save(ASSETS / "icon-1024.png")

    iconset = Path(tempfile.mkdtemp(suffix=".iconset"))
    try:
        for size in (16, 32, 64, 128, 256, 512):
            for scale, suffix in ((1, ""), (2, "@2x")):
                icon.resize((size * scale, size * scale), Image.LANCZOS).save(
                    iconset / f"icon_{size}x{size}{suffix}.png"
                )
        shutil.copy(ASSETS / "icon-1024.png", iconset / "icon_512x512@2x.png")
        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(ASSETS / "icon.icns")],
            check=True,
        )
    finally:
        shutil.rmtree(iconset, ignore_errors=True)

    print(f"wrote {ASSETS / 'icon-1024.png'}")
    print(f"wrote {ASSETS / 'icon.icns'}")


if __name__ == "__main__":
    main()
