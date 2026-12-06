#!/usr/bin/env python3
"""Generate every app icon from assets/logo-steemvault.png.

The source is a transparent wallet illustration, so each platform gets a
branded background (rounded square, circle, or full bleed) sized to that
platform's masking rules.

Outputs:
  src-tauri/icons/            desktop (Windows / macOS / Linux)
  src-tauri/icons/android/    Android adaptive + legacy + monochrome
  src-tauri/icons/ios/        iOS AppIcon set + Contents.json
  public/                     web favicons, PWA + maskable icons, manifest
  assets/icon-preview.png     contact sheet for visual QA

Run from the repository root:
    python scripts/generate-icons.py
"""

from __future__ import annotations

import base64
import json
import shutil
import struct
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "logo-steemvault.png"
ICONS = ROOT / "src-tauri" / "icons"
ANDROID = ICONS / "android"
IOS = ICONS / "ios"
PUBLIC = ROOT / "public"

BRAND_TOP = (34, 139, 255)
BRAND_BOTTOM = (4, 36, 94)
BRAND = "#0a84f8"

ANDROID_DENSITIES = {
    "mdpi": 1.0,
    "hdpi": 1.5,
    "xhdpi": 2.0,
    "xxhdpi": 3.0,
    "xxxhdpi": 4.0,
}

# Android launchers mask icons aggressively (circles, squircles, themed
# shapes). Keep extra padding so the wallet artwork is never clipped.
ANDROID_LEGACY_COVERAGE = 0.66
ANDROID_ROUND_COVERAGE = 0.64
ANDROID_ADAPTIVE_COVERAGE = 0.56

# iOS filename -> pixel size for the Tauri asset-catalog layout.
IOS_FILES = {
    "AppIcon-20x20@1x.png": 20,
    "AppIcon-20x20@2x.png": 40,
    "AppIcon-20x20@2x-1.png": 40,
    "AppIcon-20x20@3x.png": 60,
    "AppIcon-29x29@1x.png": 29,
    "AppIcon-29x29@2x.png": 58,
    "AppIcon-29x29@2x-1.png": 58,
    "AppIcon-29x29@3x.png": 87,
    "AppIcon-40x40@1x.png": 40,
    "AppIcon-40x40@2x.png": 80,
    "AppIcon-40x40@2x-1.png": 80,
    "AppIcon-40x40@3x.png": 120,
    "AppIcon-60x60@2x.png": 120,
    "AppIcon-60x60@3x.png": 180,
    "AppIcon-76x76@1x.png": 76,
    "AppIcon-76x76@2x.png": 152,
    "AppIcon-83.5x83.5@2x.png": 167,
    "AppIcon-512@2x.png": 1024,
}


def load_content() -> Image.Image:
    """Crop the source to its visible artwork."""
    source = Image.open(SOURCE).convert("RGBA")
    bbox = source.getchannel("A").getbbox()
    if not bbox:
        raise SystemExit(f"{SOURCE} is fully transparent")
    return source.crop(bbox)


CONTENT = load_content()


def gradient(size: int) -> Image.Image:
    top, bottom = BRAND_TOP, BRAND_BOTTOM
    image = Image.new("RGB", (size, size))
    draw = ImageDraw.Draw(image)
    for y in range(size):
        t = y / max(size - 1, 1)
        colour = tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        draw.line([(0, y), (size, y)], fill=colour)
    return image.convert("RGBA")


def rounded_background(size: int, radius_ratio: float = 0.22) -> Image.Image:
    """Branded rounded square with transparent outer corners."""
    image = gradient(size)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, size - 1, size - 1), radius=round(size * radius_ratio), fill=255
    )
    image.putalpha(mask)
    return image


def circle_background(size: int) -> Image.Image:
    image = gradient(size)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
    image.putalpha(mask)
    return image


def compose(
    size: int,
    coverage: float,
    *,
    background: Image.Image | None = None,
    artwork: Image.Image | None = None,
) -> Image.Image:
    """Center artwork in a square canvas.

    ``coverage`` is the fraction of the canvas taken by the artwork's longest
    side. ``background=None`` produces a transparent canvas.
    """
    art = CONTENT if artwork is None else artwork
    scale = (coverage * size) / max(art.size)
    width = max(1, round(art.width * scale))
    height = max(1, round(art.height * scale))
    resized = art.resize((width, height), Image.LANCZOS)

    if background is None:
        canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    else:
        canvas = background.resize((size, size), Image.LANCZOS).convert("RGBA")

    canvas.alpha_composite(resized, ((size - width) // 2, (size - height) // 2))
    return canvas


def desktop_icon(size: int, coverage: float = 0.98) -> Image.Image:
    """Transparent desktop icon: the artwork fills the canvas, no background."""
    return compose(size, coverage)


def app_icon(size: int, coverage: float = 0.80) -> Image.Image:
    """Rounded-square icon used by favicons and Android legacy launchers."""
    return compose(size, coverage, background=rounded_background(size))


def opaque(size: int, coverage: float = 0.80) -> Image.Image:
    """Full-bleed square icon for platforms that apply their own mask."""
    return compose(size, coverage, background=gradient(size))


def maskable(size: int, coverage: float = 0.68) -> Image.Image:
    return opaque(size, coverage)


def round_icon(size: int, coverage: float = 0.78) -> Image.Image:
    return compose(size, coverage, background=circle_background(size))


def monochrome_artwork() -> Image.Image:
    """Extract the light wallet body as a one-colour silhouette.

    Bright pixels become white; the blue Steem mark stays as negative space.
    """
    source = Image.open(SOURCE).convert("RGBA")
    red, green, blue, alpha = source.split()
    # min(r,g,b) is high only for the white/light wallet body.
    minimum = Image.new("L", source.size)
    minimum.putdata(
        [min(r, g, b) for r, g, b in zip(red.tobytes(), green.tobytes(), blue.tobytes())]
    )
    bright = minimum.point(lambda value: 255 if value >= 170 else 0)
    opaque_pixels = alpha.point(lambda value: 255 if value >= 200 else 0)
    mask = Image.new("L", source.size)
    mask.putdata(
        [255 if b and o else 0 for b, o in zip(bright.tobytes(), opaque_pixels.tobytes())]
    )
    bbox = mask.getbbox()
    if not bbox:
        raise SystemExit("could not derive a monochrome silhouette")
    mask = mask.crop(bbox)

    white = Image.new("RGBA", mask.size, (255, 255, 255, 255))
    white.putalpha(mask)
    return white


MONOCHROME = monochrome_artwork()


def save_png(image: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, format="PNG", optimize=True)


def write_ico(sizes: list[int], path: Path) -> None:
    largest = max(sizes)
    desktop_icon(largest).save(path, format="ICO", sizes=[(s, s) for s in sizes])


def png_bytes(image: Image.Image) -> bytes:
    buffer = BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def write_icns(path: Path) -> None:
    """Write a modern PNG-backed ICNS with every macOS slot."""
    chunks = [
        (b"icp4", 16),
        (b"icp5", 32),
        (b"icp6", 64),
        (b"ic07", 128),
        (b"ic08", 256),
        (b"ic09", 512),
        (b"ic10", 1024),
        (b"ic11", 32),
        (b"ic12", 64),
        (b"ic13", 256),
        (b"ic14", 512),
    ]
    payload = [(kind, png_bytes(desktop_icon(size))) for kind, size in chunks]
    total = 8 + sum(8 + len(data) for _, data in payload)
    with path.open("wb") as handle:
        handle.write(b"icns")
        handle.write(struct.pack(">I", total))
        for kind, data in payload:
            handle.write(kind)
            handle.write(struct.pack(">I", len(data) + 8))
            handle.write(data)


def build_desktop() -> None:
    ICONS.mkdir(parents=True, exist_ok=True)
    for size in (16, 24, 32, 48, 64, 128, 256, 512):
        save_png(desktop_icon(size), ICONS / f"{size}x{size}.png")
    save_png(desktop_icon(512), ICONS / "icon.png")
    save_png(desktop_icon(256), ICONS / "128x128@2x.png")

    write_ico([16, 24, 32, 48, 64, 128, 256], ICONS / "icon.ico")
    write_icns(ICONS / "icon.icns")

    # Windows Store / MSIX tile assets: transparent artwork, no background.
    for size in (30, 44, 71, 89, 107, 142, 150, 284, 310):
        save_png(desktop_icon(size, coverage=0.96), ICONS / f"Square{size}x{size}Logo.png")
    save_png(desktop_icon(50, coverage=0.96), ICONS / "StoreLogo.png")


def build_ios() -> None:
    IOS.mkdir(parents=True, exist_ok=True)
    for name, size in IOS_FILES.items():
        save_png(opaque(size, coverage=0.80), IOS / name)
    (IOS / "Contents.json").write_text(
        json.dumps(ios_contents(), indent=2) + "\n", encoding="utf-8"
    )


def ios_contents() -> dict:
    entries = []
    iphone = [
        ("20x20", "2x", "AppIcon-20x20@2x.png"),
        ("20x20", "3x", "AppIcon-20x20@3x.png"),
        ("29x29", "2x", "AppIcon-29x29@2x.png"),
        ("29x29", "3x", "AppIcon-29x29@3x.png"),
        ("40x40", "2x", "AppIcon-40x40@2x.png"),
        ("40x40", "3x", "AppIcon-40x40@3x.png"),
        ("60x60", "2x", "AppIcon-60x60@2x.png"),
        ("60x60", "3x", "AppIcon-60x60@3x.png"),
    ]
    ipad = [
        ("20x20", "1x", "AppIcon-20x20@1x.png"),
        ("20x20", "2x", "AppIcon-20x20@2x-1.png"),
        ("29x29", "1x", "AppIcon-29x29@1x.png"),
        ("29x29", "2x", "AppIcon-29x29@2x-1.png"),
        ("40x40", "1x", "AppIcon-40x40@1x.png"),
        ("40x40", "2x", "AppIcon-40x40@2x-1.png"),
        ("76x76", "1x", "AppIcon-76x76@1x.png"),
        ("76x76", "2x", "AppIcon-76x76@2x.png"),
        ("83.5x83.5", "2x", "AppIcon-83.5x83.5@2x.png"),
    ]
    for size, scale, filename in iphone:
        entries.append(
            {"filename": filename, "idiom": "iphone", "scale": scale, "size": size}
        )
    for size, scale, filename in ipad:
        entries.append(
            {"filename": filename, "idiom": "ipad", "scale": scale, "size": size}
        )
    entries.append(
        {
            "filename": "AppIcon-512@2x.png",
            "idiom": "ios-marketing",
            "scale": "1x",
            "size": "1024x1024",
        }
    )
    return {"images": entries, "info": {"author": "xcode", "version": 1}}


def build_android() -> None:
    # Legacy launcher icons use a rounded branded tile.
    for density, scale in ANDROID_DENSITIES.items():
        folder = ANDROID / f"mipmap-{density}"
        folder.mkdir(parents=True, exist_ok=True)
        legacy = round(48 * scale)
        save_png(
            app_icon(legacy, coverage=ANDROID_LEGACY_COVERAGE),
            folder / "ic_launcher.png",
        )
        save_png(
            round_icon(legacy, coverage=ANDROID_ROUND_COVERAGE),
            folder / "ic_launcher_round.png",
        )

        # Adaptive layers use the 108dp canvas. The foreground stays inside
        # the safe zone so circular and squircle masks do not crop the wallet.
        canvas = round(108 * scale)
        save_png(
            compose(canvas, ANDROID_ADAPTIVE_COVERAGE, artwork=CONTENT),
            folder / "ic_launcher_foreground.png",
        )
        save_png(
            compose(canvas, ANDROID_ADAPTIVE_COVERAGE, artwork=MONOCHROME),
            folder / "ic_launcher_monochrome.png",
        )
        save_png(gradient(canvas), folder / "ic_launcher_background.png")

    anydpi = ANDROID / "mipmap-anydpi-v26"
    anydpi.mkdir(parents=True, exist_ok=True)
    adaptive = """<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@mipmap/ic_launcher_background"/>
  <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
  <monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>
</adaptive-icon>
"""
    (anydpi / "ic_launcher.xml").write_text(adaptive, encoding="utf-8")
    (anydpi / "ic_launcher_round.xml").write_text(adaptive, encoding="utf-8")

    values = ANDROID / "values"
    values.mkdir(parents=True, exist_ok=True)
    (values / "ic_launcher_background.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        "<resources>\n"
        f'  <color name="ic_launcher_background">{BRAND}</color>\n'
        "</resources>\n",
        encoding="utf-8",
    )


def sync_android_project() -> None:
    """Copy the generated Android resources into the Tauri Android project."""
    res = ROOT / "src-tauri" / "gen" / "android" / "app" / "src" / "main" / "res"
    if not res.exists():
        return
    folders = [
        "mipmap-anydpi-v26",
        "values",
        *[f"mipmap-{density}" for density in ANDROID_DENSITIES],
    ]
    for name in folders:
        source_dir = ANDROID / name
        if not source_dir.exists():
            continue
        target_dir = res / name
        target_dir.mkdir(parents=True, exist_ok=True)
        for file in source_dir.iterdir():
            if file.is_file():
                shutil.copy2(file, target_dir / file.name)


def build_web() -> None:
    PUBLIC.mkdir(parents=True, exist_ok=True)
    write_ico([16, 24, 32, 48, 64], PUBLIC / "favicon.ico")
    for size in (16, 32, 48):
        save_png(app_icon(size, coverage=0.82), PUBLIC / f"favicon-{size}x{size}.png")
    save_png(opaque(180, coverage=0.80), PUBLIC / "apple-touch-icon.png")

    # PWA "any" icons: full-bleed artwork on the brand gradient.
    for size in (192, 512):
        save_png(opaque(size, coverage=0.80), PUBLIC / f"android-chrome-{size}x{size}.png")
        # Maskable icons keep the artwork inside the central safe zone.
        save_png(maskable(size, coverage=0.68), PUBLIC / f"maskable-{size}x{size}.png")

    save_png(app_icon(512), PUBLIC / "logo-512.png")
    save_png(app_icon(192), PUBLIC / "logo-192.png")
    # Transparent logo used by the in-app navigation and login branding.
    save_png(desktop_icon(256), PUBLIC / "logo-transparent-256.png")

    # Windows pinned-site tile.
    save_png(opaque(150, coverage=0.78), PUBLIC / "mstile-150x150.png")
    (PUBLIC / "browserconfig.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        "<browserconfig>\n"
        "  <msapplication>\n"
        "    <tile>\n"
        '      <square150x150logo src="/mstile-150x150.png"/>\n'
        f"      <TileColor>{BRAND}</TileColor>\n"
        "    </tile>\n"
        "  </msapplication>\n"
        "</browserconfig>\n",
        encoding="utf-8",
    )

    manifest = {
        "name": "Steem Vault Wallet",
        "short_name": "Steem Vault",
        "description": "A native, Rust-secured Steem wallet by SteemPro.",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "orientation": "any",
        "background_color": BRAND,
        "theme_color": BRAND,
        "icons": [
            {
                "src": "/android-chrome-192x192.png",
                "sizes": "192x192",
                "type": "image/png",
                "purpose": "any",
            },
            {
                "src": "/android-chrome-512x512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "any",
            },
            {
                "src": "/maskable-192x192.png",
                "sizes": "192x192",
                "type": "image/png",
                "purpose": "maskable",
            },
            {
                "src": "/maskable-512x512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "maskable",
            },
        ],
    }
    (PUBLIC / "site.webmanifest").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
    )

    # SVG wrapper for browsers that prefer a vector favicon. The payload is a
    # raster snapshot, but the file keeps the tab icon crisp at any zoom.
    png = base64.b64encode(png_bytes(app_icon(128, coverage=0.82))).decode("ascii")
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" '
        'width="128" height="128">\n'
        f'  <image width="128" height="128" href="data:image/png;base64,{png}"/>\n'
        "</svg>\n"
    )
    (PUBLIC / "favicon.svg").write_text(svg, encoding="utf-8")


def build_preview() -> None:
    """Contact sheet of representative exports."""
    tiles = [
        ("Desktop 512", desktop_icon(512)),
        ("macOS 1024", desktop_icon(1024)),
        ("Windows 256", desktop_icon(256)),
        ("Web 180", opaque(180, coverage=0.80)),
        ("PWA 192", opaque(192, coverage=0.80)),
        ("Maskable 192", maskable(192, coverage=0.68)),
        ("Android fg", compose(216, 0.72)),
        ("Android round", round_icon(192, coverage=0.78)),
        ("Android mono", compose(216, 0.72, artwork=MONOCHROME)),
        ("iOS 1024", opaque(1024, coverage=0.80)),
    ]
    cell = 200
    columns = 5
    rows = (len(tiles) + columns - 1) // columns
    sheet = Image.new("RGB", (columns * cell, rows * (cell + 28)), (18, 22, 32))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.load_default(size=15)
    except TypeError:
        font = ImageFont.load_default()

    for index, (label, image) in enumerate(tiles):
        column, row = index % columns, index // columns
        x, y = column * cell, row * (cell + 28)
        thumb = image.copy()
        thumb.thumbnail((cell - 24, cell - 24), Image.LANCZOS)
        if thumb.mode == "RGBA":
            backdrop = Image.new("RGBA", thumb.size, (32, 38, 52, 255))
            backdrop.alpha_composite(thumb)
            thumb = backdrop.convert("RGB")
        sheet.paste(
            thumb,
            (x + (cell - thumb.width) // 2, y + (cell - thumb.height) // 2 + 6),
        )
        text_width = draw.textlength(label, font=font)
        draw.text(
            (x + (cell - text_width) / 2, y + cell + 4),
            label,
            fill=(210, 220, 235),
            font=font,
        )
    save_png(sheet, ROOT / "assets" / "icon-preview.png")


def main() -> None:
    if not SOURCE.exists():
        raise SystemExit(f"missing source logo: {SOURCE}")
    build_desktop()
    build_ios()
    build_android()
    sync_android_project()
    build_web()
    build_preview()
    print(f"generated icons from {SOURCE}")


if __name__ == "__main__":
    main()
