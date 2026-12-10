#!/usr/bin/env python3
"""Regenerate the Windows 11 application icon.

Windows uses a flatter, more square Fluent tile than the macOS squircle: a
rounded blue tile with a subtle vertical gradient and no outer border. The tile
itself is split into the editor pane and a filled preview pane, so the app
stays recognisable on every platform.

This is a developer tool only; it needs Pillow. It writes
assets/icon-windows-1024.png and the multi-size assets/icon.ico used by the
executable, window and taskbar.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"

CANVAS = 2048  # drawn at 2x and downsampled for smooth edges
OUTPUT = 1024
TILE = (64, 64, 1984, 1984)
TILE_RADIUS = 180

CENTER = CANVAS // 2
OUTLINE_STROKE = 64

TEXT_X = 300
TEXT_Y = (684, 1024, 1364)
TEXT_LENGTH = (480, 320, 400)
TEXT_STROKE = 96

WHITE = (255, 255, 255, 255)
SIZES = [(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]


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

    # Fluent-blue tile with a subtle vertical gradient. No outer border.
    tile = vertical_gradient(CANVAS, TILE, (43, 136, 216), (0, 90, 158))
    tile.putalpha(mask)
    canvas = add_layer(canvas, tile)

    # Filled preview pane: the right half of the icon.
    right_mask = rounded_mask(CANVAS, TILE, TILE_RADIUS)
    ImageDraw.Draw(right_mask).rectangle([0, 0, CENTER, CANVAS], fill=0)
    right_layer = vertical_gradient(CANVAS, TILE, (255, 255, 255), (236, 245, 255))
    right_layer.putalpha(right_mask)
    canvas = Image.alpha_composite(canvas, right_layer)

    # Small white outline around the left editor pane. Pillow draws the stroke
    # inward from the box, so using the tile box keeps it flush with the edge.
    outline_mask = Image.new("L", (CANVAS, CANVAS), 0)
    ImageDraw.Draw(outline_mask).rounded_rectangle(
        TILE,
        radius=TILE_RADIUS,
        outline=255,
        width=OUTLINE_STROKE,
    )
    ImageDraw.Draw(outline_mask).rectangle([CENTER, 0, CANVAS, CANVAS], fill=0)
    outline_layer = Image.new("RGBA", (CANVAS, CANVAS), WHITE)
    outline_layer.putalpha(outline_mask)
    canvas = Image.alpha_composite(canvas, outline_layer)

    # Left-side text lines.
    draw = ImageDraw.Draw(canvas)
    for y, length in zip(TEXT_Y, TEXT_LENGTH):
        round_line(draw, [(TEXT_X, y), (TEXT_X + length, y)], WHITE, TEXT_STROKE)

    icon = canvas.resize((OUTPUT, OUTPUT), Image.LANCZOS)
    ASSETS.mkdir(parents=True, exist_ok=True)
    icon.save(ASSETS / "icon-windows-1024.png")
    icon.save(ASSETS / "icon.ico", format="ICO", sizes=SIZES)

    print(f"wrote {ASSETS / 'icon-windows-1024.png'}")
    print(f"wrote {ASSETS / 'icon.ico'} ({ (ASSETS / 'icon.ico').stat().st_size } bytes)")


if __name__ == "__main__":
    main()
