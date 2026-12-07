"""Daisy Bloom's icon art from the Daisy flower (daisy.svg, a copy of Daisy Meadow's
web/public/favicon.svg): the flower head in its own colours on a dark squircle tile (Apple's
continuous corner, approximated by a superellipse of exponent 5). Writes art-512.png, ../icon.ico (as
BMP, at the sizes the Windows shell asks for) and apps/web's PWA icons. Then run build.py for
the macOS .icns, icon-1024.png and the Linux sizes.

Needs rsvg-convert (librsvg) on PATH to rasterise the flower.
Run: uv run --with pillow --with numpy python daisy_art.py [--out DIR] [--tile light|dark]
(--out writes only art-512.png there, for trying a variant.)"""
import argparse, io, os, subprocess
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "..", "..", "..", "web", "pwa", "icons")
SVG = os.path.join(HERE, "daisy.svg")
SPAN = 0.68  # the flower's width as a share of the tile
TILES = {"dark": ("#242424", "#0c0c0c"), "light": ("#ffffff", "#e9e9e9")}


def rgb(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], dtype=float)


def flower(width):
    """daisy.svg rasterised `width` px wide."""
    png = subprocess.run(["rsvg-convert", "-w", str(width), SVG], check=True, capture_output=True).stdout
    return Image.open(io.BytesIO(png)).convert("RGBA")


def draw(size, tile, full_bleed=False):
    """The tile at `size` px, 4x supersampled. `full_bleed`: an opaque square (maskable, touch)."""
    s = size * 4
    yy, xx = np.mgrid[0:s, 0:s] + 0.5
    u, v = xx / s * 2 - 1, yy / s * 2 - 1
    alpha = np.ones((s, s)) if full_bleed else (np.abs(u) ** 5 + np.abs(v) ** 5 <= 1).astype(float)
    top, bottom = rgb(TILES[tile][0]), rgb(TILES[tile][1])
    t = (yy / s)[..., None]
    img = top * (1 - t) + bottom * t
    out = Image.fromarray(np.dstack([img, alpha * 255]).round().clip(0, 255).astype(np.uint8), "RGBA")
    # A maskable icon keeps its art in the middle 80% circle: the flower shrinks to fit it.
    w = round(s * SPAN * (0.8 if full_bleed else 1.0))
    art = flower(w)
    head = Image.new("RGBA", out.size, (0, 0, 0, 0))
    head.paste(art, ((s - art.width) // 2, (s - art.height) // 2))
    # Only where the tile is: the flower stays inside the squircle.
    head.putalpha(Image.fromarray((np.asarray(head)[..., 3] * alpha).astype(np.uint8)))
    out.alpha_composite(head)
    return out.resize((size, size), Image.LANCZOS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out")
    ap.add_argument("--tile", default="dark", choices=TILES)
    a = ap.parse_args()
    if a.out:
        draw(512, a.tile).save(os.path.join(a.out, f"art-512-{a.tile}.png"), optimize=True)
        return
    draw(512, a.tile).save(os.path.join(HERE, "art-512.png"), optimize=True)
    ico = [draw(s, a.tile) for s in (256, 128, 96, 64, 48, 40, 32, 24, 20, 16)]
    ico[0].save(os.path.join(HERE, "..", "icon.ico"), sizes=[i.size for i in ico], append_images=ico[1:], bitmap_format="bmp")
    for name, s in (("favicon-32", 32), ("favicon-96", 96), ("icon-192", 192), ("icon-512", 512)):
        draw(s, a.tile).save(os.path.join(WEB, f"{name}.png"), optimize=True)
    for name, s in (("maskable-192", 192), ("maskable-512", 512), ("apple-touch-icon", 180)):
        draw(s, a.tile, full_bleed=True).convert("RGB").save(os.path.join(WEB, f"{name}.png"), optimize=True)


main()
