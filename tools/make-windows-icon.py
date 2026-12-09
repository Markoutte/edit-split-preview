#!/usr/bin/env python3
"""Regenerate assets/icon.ico (Windows) from assets/icon-1024.png.

The Windows shell embeds this icon in the executable and loads it for the
window and taskbar. Multi-size ICO keeps Explorer, the taskbar and Alt-Tab
sharp at every DPI.
"""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "icon-1024.png"
TARGET = ROOT / "assets" / "icon.ico"
SIZES = [(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]


def main() -> None:
    image = Image.open(SOURCE).convert("RGBA")
    image.save(TARGET, format="ICO", sizes=SIZES)
    print(f"wrote {TARGET} ({TARGET.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
