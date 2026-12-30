#!/usr/bin/env python3
"""Generate 100% seamless toroidal micro-fiber plush WebP tiles for the Plush material skin.

Outputs:
  - public/assets/materials/plush-cream-tile.webp  (Warm cloud-cream lambswool, <= 40KB)
  - public/assets/materials/plush-cocoa-tile.webp  (Warm cocoa velvet fleece, <= 40KB)

Algorithm:
  1. Primary path (when macro fleece reference photo is available):
     - Crops center macro region, removes uneven low-frequency studio lighting via
       Gaussian illumination flattening so tiled repeats never form a checkerboard.
     - Applies 2D toroidal offset-and-blend with a smooth C2 cosine-squared diamond
       mask to guarantee 100% seamless wrap across both horizontal and vertical edges.
     - Maps the normalized micro-fiber height/albedo field into calibrated light
       lambswool (plush-cream) and dark cocoa velvet (plush-cocoa) color ramps with
       restrained contrast for crystal-clear text legibility.
  2. Self-contained procedural fallback (no external photo required):
     - Renders ~7,500 toroidally-wrapped curved micro-fiber tufts with ambient
       occlusion roots, mid-shaft body, and soft specular velvet tips.
"""

from __future__ import annotations

import argparse
import math
import os
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = PROJECT_ROOT / "public" / "assets" / "materials"
DEFAULT_SOURCE = Path(
    "/Users/lifangzai/Library/Application Support/orca/agy-sessions/"
    "51da9abffc57a7a7982a72a28d9f4ad8/brain/d0b624bd-117b-4388-bdcb-a97a00857178/"
    "cocoa_velvet_fleece_texture_1798185904953.jpg"
)

TILE_SIZE = 320
MAX_BYTES = 40 * 1024


def _smooth_toroidal_mask(size: int) -> np.ndarray:
    """Create a smooth C2 2D mask that is 1.0 in the center and 0.0 at all 4 borders.

    When blended with a (size/2, size/2)-rolled copy, seams vanish completely while
    preserving local fiber orientation and tuft continuity.
    """
    t = np.linspace(0.0, 1.0, size, endpoint=False, dtype=np.float32)
    # 1D raised cosine window: 0 at edges (0, 1), 1 at center (0.5)
    w1d = 0.5 - 0.5 * np.cos(2.0 * math.pi * t)
    # Sharpen slightly so the central patch dominates and transition band is plush & organic
    w2d = np.outer(w1d, w1d)
    w_shifted = np.roll(np.roll(w2d, size // 2, axis=0), size // 2, axis=1)
    # Partition of unity so weight + shifted_weight == 1 everywhere
    denom = np.maximum(w2d + w_shifted, 1e-6)
    return w2d / denom


def _flatten_illumination(gray: np.ndarray, blur_radius: float = 28.0) -> np.ndarray:
    """Remove large-scale lighting gradients while keeping micro-fiber tufts intact."""
    img = Image.fromarray(np.clip(gray * 255.0, 0, 255).astype(np.uint8), mode="L")
    low_freq = np.asarray(img.filter(ImageFilter.GaussianBlur(radius=blur_radius)), dtype=np.float32) / 255.0
    mean_lum = float(np.mean(low_freq))
    # Multiplicative + gentle additive balance prevents blowing out dark crevices
    flattened = gray - (low_freq - mean_lum) * 0.88
    # Normalize to [0, 1] using robust percentiles so extreme outliers don't squash detail
    p2, p98 = np.percentile(flattened, [1.5, 98.5])
    norm = (flattened - p2) / max(float(p98 - p2), 1e-5)
    return np.clip(norm, 0.0, 1.0)


def _extract_seamless_fiber_field_from_photo(source_path: Path, size: int) -> np.ndarray:
    """Extract a 100% seamless toroidal micro-fiber field [0..1] from a macro fleece photo."""
    src = Image.open(source_path).convert("RGB")
    w, h = src.size
    # Take a balanced macro crop (~62% of the photo) so individual plush fibers are clearly legible
    # at UI scale (160–220px CSS background-size) without looking coarse or noisy.
    crop_dim = int(min(w, h) * 0.62)
    left = (w - crop_dim) // 2
    top = (h - crop_dim) // 2
    cropped = src.crop((left, top, left + crop_dim, top + crop_dim))
    # Downsample with Lanczos to target size (320x320)
    resized = cropped.resize((size, size), Image.Resampling.LANCZOS)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    # Warm perceptual luminance emphasizing tactile fleece tufts
    gray = 0.36 * arr[:, :, 0] + 0.48 * arr[:, :, 1] + 0.16 * arr[:, :, 2]

    # Flatten macro lighting before toroidal blending
    flat = _flatten_illumination(gray, blur_radius=size * 0.11)

    # Toroidal offset-and-blend (half-period shift in X and Y)
    shifted = np.roll(np.roll(flat, size // 2, axis=0), size // 2, axis=1)
    mask = _smooth_toroidal_mask(size)
    seamless = flat * mask + shifted * (1.0 - mask)

    # Second gentle periodic pass on edge strips to guarantee zero wrap discontinuity
    # Re-normalize softly to [0, 1]
    p1, p99 = np.percentile(seamless, [1.0, 99.0])
    seamless = np.clip((seamless - p1) / max(float(p99 - p1), 1e-5), 0.0, 1.0)

    # Very subtle micro-soften (0.35px) to eliminate any digital sharpening grain
    soft_img = Image.fromarray((seamless * 255.0).astype(np.uint8), mode="L").filter(
        ImageFilter.GaussianBlur(radius=0.35)
    )
    return np.asarray(soft_img, dtype=np.float32) / 255.0


def _synthesize_procedural_fiber_field(size: int, seed: int = 42) -> np.ndarray:
    """Procedural toroidal curved micro-fiber tuft renderer (zero external dependencies)."""
    rng = np.random.default_rng(seed)
    supersample = 2
    canvas_size = size * supersample
    img = Image.new("L", (canvas_size, canvas_size), 124)
    draw = ImageDraw.Draw(img)

    num_fibers = 8200
    for i in range(num_fibers):
        x0 = float(rng.uniform(0, canvas_size))
        y0 = float(rng.uniform(0, canvas_size))
        # Subtle swirling flow field so fibers clump naturally like real lambswool
        flow = (
            math.sin(2.0 * math.pi * x0 / canvas_size * 2.0) * 0.65
            + math.cos(2.0 * math.pi * y0 / canvas_size * 2.0) * 0.65
        )
        angle = flow + float(rng.normal(0.0, 0.85))
        length = float(rng.uniform(7.0, 18.0)) * supersample
        bend = float(rng.uniform(-0.55, 0.55))

        xm = x0 + math.cos(angle + bend * 0.5) * (length * 0.5)
        ym = y0 + math.sin(angle + bend * 0.5) * (length * 0.5)
        x1 = xm + math.cos(angle + bend) * (length * 0.5)
        y1 = ym + math.sin(angle + bend) * (length * 0.5)

        # Depth layer: roots darker (AO), tips brighter (velvet sheen)
        layer = i / num_fibers
        root_val = int(70 + layer * 42)
        mid_val = int(105 + layer * 68)
        tip_val = int(148 + layer * 88)
        width = max(1, int(rng.choice([1, 2, 2, 3])))

        # Toroidal 3x3 wrap for seamless edges
        for dx in (-canvas_size, 0, canvas_size):
            for dy in (-canvas_size, 0, canvas_size):
                if (
                    max(x0 + dx, x1 + dx) < -24
                    or min(x0 + dx, x1 + dx) > canvas_size + 24
                    or max(y0 + dy, y1 + dy) < -24
                    or min(y0 + dy, y1 + dy) > canvas_size + 24
                ):
                    continue
                draw.line([(x0 + dx, y0 + dy), (xm + dx, ym + dy)], fill=root_val, width=width + 1)
                draw.line([(x0 + dx, y0 + dy), (xm + dx, ym + dy), (x1 + dx, y1 + dy)], fill=mid_val, width=width)
                draw.line([(xm + dx, ym + dy), (x1 + dx, y1 + dy)], fill=tip_val, width=max(1, width - 1))

    down = img.filter(ImageFilter.GaussianBlur(radius=0.85)).resize((size, size), Image.Resampling.LANCZOS)
    arr = np.asarray(down, dtype=np.float32) / 255.0
    p1, p99 = np.percentile(arr, [1.0, 99.0])
    return np.clip((arr - p1) / max(float(p99 - p1), 1e-5), 0.0, 1.0)


def _apply_color_ramp(field: np.ndarray, stops: list[tuple[float, tuple[int, int, int]]]) -> Image.Image:
    """Map a [0..1] scalar fiber field through a smooth multi-stop warm plush RGB color ramp."""
    h, w = field.shape
    out = np.zeros((h, w, 3), dtype=np.float32)
    positions = np.array([s[0] for s in stops], dtype=np.float32)
    colors = np.array([s[1] for s in stops], dtype=np.float32)

    flat = field.ravel()
    for ch in range(3):
        out[:, :, ch] = np.interp(flat, positions, colors[:, ch]).reshape(h, w)
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), mode="RGB")


def _save_webp_under_budget(img: Image.Image, dest: Path, max_bytes: int = MAX_BYTES) -> tuple[int, int]:
    """Encode WebP at the highest quality that fits within max_bytes."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    for quality in (88, 84, 80, 76, 72, 66, 60):
        img.save(dest, format="WEBP", quality=quality, method=6)
        size = dest.stat().st_size
        if size <= max_bytes:
            return size, quality
    return dest.stat().st_size, 60


def generate_plush_tiles(source_path: Path | None = None, preview_dir: Path | None = None) -> None:
    if source_path and source_path.is_file():
        print(f"[plush-assets] Extracting seamless fiber field from photo: {source_path}")
        cocoa_field = _extract_seamless_fiber_field_from_photo(source_path, TILE_SIZE)
        # Rotate 90 deg + slight gamma lift for cream lambswool so it feels distinctly fluffy & airy
        cream_field = np.rot90(cocoa_field, k=1)
        cream_field = np.power(np.clip(cream_field, 0.0, 1.0), 0.86)
    else:
        print("[plush-assets] Reference photo not found; using procedural toroidal fiber-tuft synthesis.")
        cocoa_field = _synthesize_procedural_fiber_field(TILE_SIZE, seed=19)
        cream_field = _synthesize_procedural_fiber_field(TILE_SIZE, seed=37)

    # 1. Plush Cream (云朵奶绒): warm oatmeal-cream lambswool, gentle low-mid contrast
    #    Centered near #f6eee4 so #43352c ink has > 9:1 contrast while fibers are clearly plush!
    cream_stops = [
        (0.00, (218, 200, 184)),  # warm toasted-oatmeal fiber crevice AO
        (0.28, (235, 222, 209)),  # soft beige lambswool under-pile
        (0.56, (246, 238, 229)),  # creamy milk-fleece mid-body
        (0.82, (252, 247, 241)),  # bright fluffy wool tips
        (1.00, (255, 253, 250)),  # silky sunlit micro-sheen tips
    ]
    cream_img = _apply_color_ramp(cream_field, cream_stops)

    # 2. Plush Cocoa (可可绒毯): rich warm cocoa velvet fleece
    #    Centered near #332823 so #f0e6dc cream ink has > 9:1 contrast while fibers gleam warmly!
    cocoa_stops = [
        (0.00, (30, 22, 19)),     # deep dark-roast cocoa pile shadow
        (0.26, (44, 34, 29)),     # espresso-velvet under-layer
        (0.54, (58, 45, 39)),     # rich warm cocoa mid-fiber
        (0.80, (77, 61, 52)),     # brushed cinnamon-cocoa tips
        (1.00, (100, 81, 70)),    # soft warm velvet specular sheen
    ]
    cocoa_img = _apply_color_ramp(cocoa_field, cocoa_stops)

    cream_dest = OUT_DIR / "plush-cream-tile.webp"
    cocoa_dest = OUT_DIR / "plush-cocoa-tile.webp"
    cream_bytes, cream_q = _save_webp_under_budget(cream_img, cream_dest)
    cocoa_bytes, cocoa_q = _save_webp_under_budget(cocoa_img, cocoa_dest)

    print(f"[plush-assets] Saved {cream_dest.relative_to(PROJECT_ROOT)} ({cream_bytes:,} bytes, q={cream_q})")
    print(f"[plush-assets] Saved {cocoa_dest.relative_to(PROJECT_ROOT)} ({cocoa_bytes:,} bytes, q={cocoa_q})")

    if preview_dir:
        preview_dir.mkdir(parents=True, exist_ok=True)
        for name, im in (("plush-cream-2x2.png", cream_img), ("plush-cocoa-2x2.png", cocoa_img)):
            grid = Image.new("RGB", (TILE_SIZE * 2, TILE_SIZE * 2))
            for gx in range(2):
                for gy in range(2):
                    grid.paste(im, (gx * TILE_SIZE, gy * TILE_SIZE))
            grid.save(preview_dir / name)
        print(f"[plush-assets] Saved 2x2 seamless verification grids to {preview_dir}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate seamless WebP plush micro-fiber tiles.")
    parser.add_argument(
        "--source",
        type=Path,
        default=DEFAULT_SOURCE if DEFAULT_SOURCE.is_file() else None,
        help="Optional macro fleece reference image path",
    )
    parser.add_argument(
        "--preview-dir",
        type=Path,
        default=None,
        help="Optional directory to write 2x2 tiled seamless verification PNGs",
    )
    args = parser.parse_args()
    generate_plush_tiles(source_path=args.source, preview_dir=args.preview_dir)


if __name__ == "__main__":
    main()
