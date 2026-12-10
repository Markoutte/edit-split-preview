#!/usr/bin/env python3
"""Generate the macOS application icon.

The macOS icon uses Apple's app-icon grid: a 1024x1024 transparent canvas with
an 824x824 rounded-squircle tile inset by 100 px, a soft drop shadow, a subtle
gradient and a light highlight. Inside the tile, an outlined split-view panel
shows text lines on the left and a filled preview pane on the right.

This is a developer tool only; it needs Pillow but no macOS-specific tools.
It writes assets/icon-1024.png and assets/icon.icns.

    python3 tools/make-macos-icon.py
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"

CANVAS = 2048  # drawn at 2x and downsampled for smooth edges
OUTPUT = 1024
TILE = (200, 200, 1848, 1848)  # 824 pt tile at 1024, doubled
TILE_RADIUS = 370

PANEL = (400, 330, 1648, 1718)
PANEL_RADIUS = 200
PANEL_STROKE = 80
CENTER = CANVAS // 2

TEXT_X = 578
TEXT_Y = (752, 1009, 1265)
TEXT_LENGTH = (300, 195, 255)
TEXT_STROKE = 72

WHITE = (255, 255, 255, 255)


def rounded_mask(size: int, box: tuple[int, int, int, int], radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(box, radius=radius, fill=255)
    return mask


def vertical_gradient(size: int, box: tuple[int, int, int, int], top, bottom) -> Image.Image:
    x0, y0, x1, y1 = box
    width = x1 - x0
    height = y1 - y0
    strip = Image.new("RGBA", (1, height))
    pixels = strip.load()
    for y in range(height):
        ratio = y / max(1, height - 1)
        pixels[0, y] = (
            round(top[0] + (bottom[0] - top[0]) * ratio),
            round(top[1] + (bottom[1] - top[1]) * ratio),
            round(top[2] + (bottom[2] - top[2]) * ratio),
            255,
        )
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    image.paste(strip.resize((width, height), Image.BILINEAR), (x0, y0))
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
    mask = rounded_mask(CANVAS, TILE, TILE_RADIUS)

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
    x0, y0, x1, y1 = TILE
    width = x1 - x0
    height = y1 - y0
    highlight_strip = Image.new("L", (1, height))
    highlight_pixels = highlight_strip.load()
    for y in range(height):
        strength = max(0.0, 1.0 - y / (height * 0.55)) * 62.0
        highlight_pixels[0, y] = int(strength)
    highlight = Image.new("L", (CANVAS, CANVAS), 0)
    highlight.paste(highlight_strip.resize((width, height), Image.BILINEAR), (x0, y0))
    highlight = ImageChops.multiply(highlight, mask)
    highlight_layer = Image.new("RGBA", (CANVAS, CANVAS), WHITE)
    highlight_layer.putalpha(highlight)
    canvas = Image.alpha_composite(canvas, highlight_layer)

    # Thin inner border.
    eroded = mask.filter(ImageFilter.MinFilter(7))
    border = ImageChops.subtract(mask, eroded).point(lambda value: int(value * 0.35))
    border_layer = Image.new("RGBA", (CANVAS, CANVAS), WHITE)
    border_layer.putalpha(border)
    canvas = Image.alpha_composite(canvas, border_layer)

    # Filled preview pane: the right half of the split panel.
    right_mask = rounded_mask(CANVAS, PANEL, PANEL_RADIUS)
    ImageDraw.Draw(right_mask).rectangle([0, 0, CENTER, CANVAS], fill=0)
    right_layer = Image.new("RGBA", (CANVAS, CANVAS), WHITE)
    right_layer.putalpha(right_mask)
    canvas = Image.alpha_composite(canvas, right_layer)

    # Split panel outline and left-side text lines.
    draw = ImageDraw.Draw(canvas)
    draw.rounded_rectangle(
        PANEL,
        radius=PANEL_RADIUS,
        outline=WHITE,
        width=PANEL_STROKE,
    )
    for y, length in zip(TEXT_Y, TEXT_LENGTH):
        round_line(draw, [(TEXT_X, y), (TEXT_X + length, y)], WHITE, TEXT_STROKE)

    icon = canvas.resize((OUTPUT, OUTPUT), Image.LANCZOS)
    ASSETS.mkdir(parents=True, exist_ok=True)
    icon.save(ASSETS / "icon-1024.png")
    icon.save(
        ASSETS / "icon.icns",
        format="ICNS",
        append_images=[
            icon.resize((size, size), Image.LANCZOS)
            for size in (32, 64, 256, 512)
        ],
    )

    print(f"wrote {ASSETS / 'icon-1024.png'}")
    print(f"wrote {ASSETS / 'icon.icns'}")


if __name__ == "__main__":
    main()
