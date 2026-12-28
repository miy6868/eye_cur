"""Pack 3D Blender FX sprites + generate procedural 2D FX sprites (puff, glint, impact)
into out/fx/fx.png (1024x512 RGBA) and out/fx/fx.json.
Also generates visual QA sheets in wip/fx_qa/ on light, dark, and meadow backgrounds.

Run with:
  uv run --with pillow --with numpy python scripts/mole_bake/fx_pack.py
"""
import os
import json
import math
import numpy as np
from PIL import Image, ImageDraw

BAKE_DIR = os.path.dirname(os.path.abspath(__file__))
RAW_DIR = os.path.join(BAKE_DIR, "wip", "fx_raw")
OUT_DIR = os.path.join(BAKE_DIR, "out", "fx")
QA_DIR = os.path.join(BAKE_DIR, "wip", "fx_qa")

os.makedirs(OUT_DIR, exist_ok=True)
os.makedirs(QA_DIR, exist_ok=True)


# ---------------------------------------------------------------------------
# Premultiplied-safe image helpers (zero dark halo guarantee)
# ---------------------------------------------------------------------------
def load_and_downsample_premul(path, target_size):
    """Load straight-RGBA PNG, premultiply, box-downsample (or area-downsample),
    and cleanly unpremultiply to eliminate any dark edge fringes."""
    im = Image.open(path).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32) / 255.0
    h, w, _ = arr.shape
    tw, th = target_size

    # Premultiply RGB by alpha before filtering
    a = arr[..., 3:4]
    premul = np.concatenate([arr[..., :3] * a, a], axis=-1)

    if w % tw == 0 and h % th == 0:
        fx, fy = w // tw, h // th
        # Exact box filter over (fy, fx) blocks — zero ringing, ideal for Cycles 2x SSAA
        down = premul.reshape(th, fy, tw, fx, 4).mean(axis=(1, 3))
    else:
        # Fallback: premultiplied Lanczos per channel via PIL float images
        chans = []
        for c in range(4):
            ci = Image.fromarray(premul[..., c], mode="F").resize((tw, th), Image.Resampling.LANCZOS)
            chans.append(np.clip(np.asarray(ci, dtype=np.float32), 0.0, 1.0))
        down = np.stack(chans, axis=-1)

    da = np.clip(down[..., 3:4], 0.0, 1.0)
    mask = da > 1e-4
    rgb = np.where(mask, np.clip(down[..., :3] / np.where(mask, da, 1.0), 0.0, 1.0), 0.0)
    da = np.where(mask, da, 0.0)

    out = np.concatenate([rgb, da], axis=-1)
    return Image.fromarray(np.round(out * 255.0).astype(np.uint8), mode="RGBA")


def downsample_ssaa(arr_rgba_float, factor):
    """Exact box downsample of a float32 straight-RGBA array by integer factor in premul space."""
    h, w, _ = arr_rgba_float.shape
    th, tw = h // factor, w // factor
    a = arr_rgba_float[..., 3:4]
    premul = np.concatenate([arr_rgba_float[..., :3] * a, a], axis=-1)
    down = premul.reshape(th, factor, tw, factor, 4).mean(axis=(1, 3))
    da = np.clip(down[..., 3:4], 0.0, 1.0)
    mask = da > 1e-4
    rgb = np.where(mask, np.clip(down[..., :3] / np.where(mask, da, 1.0), 0.0, 1.0), 0.0)
    da = np.where(mask, da, 0.0)
    out = np.concatenate([rgb, da], axis=-1)
    return Image.fromarray(np.round(out * 255.0).astype(np.uint8), mode="RGBA")


# ---------------------------------------------------------------------------
# Smooth 2D value noise / fBm in numpy for volumetric-style dust puffs
# ---------------------------------------------------------------------------
def _hash2(ix, iy, seed):
    n = ix * 374761393 + iy * 668265263 + seed * 1442695041
    n = (n ^ (n >> 13)) * 1274126177
    n = n ^ (n >> 16)
    return (n & 0x7FFFFFFF).astype(np.float32) / 2147483647.0


def value_noise_2d(x, y, seed=0):
    ix = np.floor(x).astype(np.int64)
    iy = np.floor(y).astype(np.int64)
    fx = x - ix
    fy = y - iy
    # Quintic smoothstep
    ux = fx * fx * fx * (fx * (fx * 6.0 - 15.0) + 10.0)
    uy = fy * fy * fy * (fy * (fy * 6.0 - 15.0) + 10.0)
    v00 = _hash2(ix, iy, seed)
    v10 = _hash2(ix + 1, iy, seed)
    v01 = _hash2(ix, iy + 1, seed)
    v11 = _hash2(ix + 1, iy + 1, seed)
    vx0 = v00 + (v10 - v00) * ux
    vx1 = v01 + (v11 - v01) * ux
    return vx0 + (vx1 - vx0) * uy


def fbm_2d(x, y, octaves=4, seed=42):
    val = np.zeros_like(x, dtype=np.float32)
    amp = 0.5
    freq = 1.0
    norm = 0.0
    for o in range(octaves):
        val += amp * value_noise_2d(x * freq, y * freq, seed + o * 17)
        norm += amp
        freq *= 2.05
        amp *= 0.5
    return val / norm


# ---------------------------------------------------------------------------
# 1. PUFF: 8-frame warm beige rising & dissipating dust cloud (128x128)
#    Layered volumetric-lit puffs with organic breakup (no donut, soft alpha)
# ---------------------------------------------------------------------------
def generate_puff_frames():
    frames = []
    size = 128
    lin = np.linspace(-1.0, 1.0, size, dtype=np.float32)
    xx, yy = np.meshgrid(lin, lin)
    rr = np.sqrt(xx * xx + yy * yy)

    # 11 asymmetric, varied-size dust puffs composited back-to-front for genuine 3D billow depth
    # (start_x, start_y, vel_x, vel_y, r0, r_grow, seed_off, persist)
    puffs = [
        (-0.08,  0.22, -0.34, -0.42, 0.20, 0.16, 1.1, 0.90),  # back-left rising
        ( 0.12,  0.20,  0.38, -0.36, 0.19, 0.17, 2.3, 0.85),  # back-right rising
        ( 0.02,  0.14,  0.08, -0.54, 0.22, 0.18, 3.7, 1.00),  # tall main rising plume
        (-0.14,  0.28, -0.44, -0.16, 0.17, 0.15, 4.9, 0.78),  # low-left curl
        ( 0.16,  0.26,  0.46, -0.12, 0.16, 0.14, 6.2, 0.82),  # low-right curl
        (-0.04,  0.18, -0.18, -0.46, 0.24, 0.16, 7.5, 0.96),  # upper-left billow
        ( 0.08,  0.16,  0.24, -0.48, 0.21, 0.17, 8.8, 0.92),  # upper-right sunlit crest
        ( 0.00,  0.24, -0.05, -0.26, 0.23, 0.12, 10.1, 0.65), # front-center dense core (fades earlier)
        (-0.10,  0.20, -0.28, -0.30, 0.15, 0.14, 11.4, 0.72), # mid-left wisp
        ( 0.10,  0.22,  0.30, -0.24, 0.15, 0.13, 12.7, 0.75), # mid-right wisp
        ( 0.03,  0.28,  0.12, -0.10, 0.14, 0.11, 14.0, 0.55), # ground-skimming trail
    ]

    # Sunset lighting colors (warm dry earth-beige dust + cool darker underside shadow)
    col_rim = np.array([0.96, 0.89, 0.75], dtype=np.float32)     # warm sunlit dust crest (upper-right)
    col_lit = np.array([0.84, 0.77, 0.65], dtype=np.float32)     # dry warm beige body
    col_shd = np.array([0.46, 0.45, 0.47], dtype=np.float32)     # cool shadowed underside

    # Global soft containment so no pixel touches the 128x128 box border
    edge_mask = np.clip((0.94 - rr) / 0.24, 0.0, 1.0)
    edge_mask = edge_mask * edge_mask * (3.0 - 2.0 * edge_mask)

    for fi in range(8):
        t = fi / 7.0  # 0 .. 1
        te = 1.0 - (1.0 - t) ** 1.75  # punchy initial burst, graceful slow drift

        # Premultiplied accumulator for back-to-front soft volumetric compositing
        acc_rgb = np.zeros((size, size, 3), dtype=np.float32)
        acc_a = np.zeros((size, size), dtype=np.float32)

        # Shared advected turbulence field for wispy breakup
        adv_y = yy + 0.42 * te
        n_coarse = fbm_2d(xx * 3.0 + 0.8, adv_y * 3.0 - 0.5, octaves=4, seed=19)
        n_fine = fbm_2d(xx * 6.5 - 1.7, adv_y * 6.5 + 2.1, octaves=3, seed=41)
        grain = value_noise_2d(xx * 18.0 + fi * 1.1, yy * 18.0 - fi * 0.9, seed=73)

        frame_fade = np.array([0.54, 0.58, 0.54, 0.46, 0.37, 0.28, 0.19, 0.11], dtype=np.float32)[fi]

        for idx, (bx, by, vx, vy, r0, rg, soff, persist) in enumerate(puffs):
            cx = bx + vx * te
            cy = by + vy * te
            rad = r0 + rg * (te ** 0.85)

            dx = (xx - cx) / rad
            dy = (yy - cy) / rad
            d2 = dx * dx + dy * dy

            # Very soft volumetric Gaussian-like falloff (never hard-edged)
            base_d = np.exp(-d2 * 1.45) * np.clip(1.0 - d2 * 0.35, 0.0, 1.0)

            # Progressive noise tearing: clouds shred into wispy fragments as they rise
            local_n = 0.58 * n_coarse + 0.42 * n_fine
            life = np.clip(1.0 - max(0.0, t - 0.10) / max(persist, 0.25), 0.0, 1.0)
            tear = 0.14 + 0.52 * (t ** 1.05)
            p_alpha = np.clip(base_d * (0.45 + 0.95 * local_n) - tear * (1.0 - local_n) * 0.72, 0.0, 1.0)
            # Feathered wispy edge
            p_alpha = (p_alpha ** 1.45) * (0.38 + 0.34 * life) * edge_mask * frame_fade

            # Per-puff 3D sphere normal perturbed by turbulence for true billow shading
            nz = np.sqrt(np.clip(1.0 - np.clip(d2, 0.0, 0.95), 0.05, 1.0))
            nx = dx * 0.82 + (n_fine - 0.5) * 0.45
            ny = dy * 0.82 + (n_coarse - 0.5) * 0.45
            nlen = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-6
            nx /= nlen
            ny /= nlen
            nz /= nlen

            # Base.py lighting: Sun upper-right (+0.65, -0.68, +0.34), Key upper-left (-0.42, -0.45, +0.78)
            sun_dot = np.clip(nx * 0.65 + ny * (-0.68) + nz * 0.34, 0.0, 1.0)
            key_dot = np.clip(nx * (-0.42) + ny * (-0.45) + nz * 0.78, 0.0, 1.0)
            global_sun = np.clip(0.5 + 0.45 * xx - 0.45 * yy, 0.0, 1.0)

            lit_f = np.clip(0.18 + 0.62 * key_dot + 0.24 * sun_dot * global_sun, 0.0, 1.0)
            p_rgb = col_shd[None, None, :] * (1.0 - lit_f[..., None]) + col_lit[None, None, :] * lit_f[..., None]

            rim_f = np.clip((sun_dot ** 1.6) * (0.45 + 0.55 * global_sun) * 0.70, 0.0, 1.0)
            p_rgb = p_rgb * (1.0 - rim_f[..., None]) + col_rim[None, None, :] * rim_f[..., None]
            p_rgb = np.clip(p_rgb * (0.93 + 0.14 * grain[..., None]), 0.0, 1.0)

            # Porter-Duff "over" in premultiplied space
            inv_a = 1.0 - p_alpha
            acc_rgb = p_rgb * p_alpha[..., None] + acc_rgb * inv_a[..., None]
            acc_a = p_alpha + acc_a * inv_a

        # Clamp max opacity to <= 0.60 (soft airy dust cloud) and cleanly unpremultiply
        mask = acc_a > 1e-4
        rgb = np.where(mask[..., None], np.clip(acc_rgb / np.where(mask[..., None], acc_a[..., None], 1.0), 0.0, 1.0), 0.0)
        # Soft-cap combined alpha at frame_fade (max 0.58 <= 0.60)
        alpha = np.where(mask, np.clip(acc_a * (frame_fade / np.maximum(acc_a.max(), frame_fade)), 0.0, 0.60), 0.0)

        rgba = np.concatenate([rgb, alpha[..., None]], axis=-1)
        frames.append(Image.fromarray(np.round(rgba * 255.0).astype(np.uint8), mode="RGBA"))

    return frames


# ---------------------------------------------------------------------------
# 2. GLINT: 64x64 small, restrained 4-pointed sparkle for additive blending
# ---------------------------------------------------------------------------
def generate_glint():
    size = 64
    ss = 2
    s = size * ss
    lin = np.linspace(-1.0, 1.0, s, dtype=np.float32)
    xx, yy = np.meshgrid(lin, lin)
    rr = np.sqrt(xx * xx + yy * yy)

    ax = np.abs(xx)
    ay = np.abs(yy)

    # Compact, understated 4-point specular twinkle (no bloated bloom or lens flare)
    ray_h = np.exp(-ay / (0.022 + 0.042 * np.exp(-ax * 6.5))) * np.exp(-ax * 5.8)
    ray_v = np.exp(-ax / (0.022 + 0.042 * np.exp(-ay * 6.5))) * np.exp(-ay * 5.8)

    # Small crisp core, minimal soft falloff
    core = np.exp(-(rr / 0.075) ** 2) * 1.05
    halo = np.exp(-(rr / 0.20) ** 2) * 0.16

    intensity = np.clip(core + halo + 0.85 * np.maximum(ray_h, ray_v), 0.0, 1.0)

    # Smooth circular cutoff well inside 64x64
    edge = np.clip((0.78 - rr) / 0.22, 0.0, 1.0)
    edge = edge * edge * (3.0 - 2.0 * edge)
    intensity = np.clip(intensity * edge, 0.0, 1.0)

    # Restrained warm ivory-gold (no neon)
    c_core = np.array([1.00, 0.98, 0.93], dtype=np.float32)
    c_glow = np.array([0.96, 0.86, 0.66], dtype=np.float32)
    t_col = np.clip(intensity ** 0.7, 0.0, 1.0)[..., None]
    rgb = c_glow[None, None, :] * (1.0 - t_col) + c_core[None, None, :] * t_col

    alpha = intensity
    rgba = np.concatenate([rgb, alpha[..., None]], axis=-1)
    return downsample_ssaa(rgba, ss)


# ---------------------------------------------------------------------------
# 3. IMPACT: 4-frame hand-drawn calligraphic hit lines (128x128, warm white)
# ---------------------------------------------------------------------------
def _draw_tapered_stroke(draw, pts, widths, fill):
    """Draw a smooth tapered hand-drawn stroke along polyline pts with per-point half-widths."""
    if len(pts) < 2:
        return
    left_side = []
    right_side = []
    for i, (px, py) in enumerate(pts):
        if i == 0:
            dx, dy = pts[1][0] - px, pts[1][1] - py
        elif i == len(pts) - 1:
            dx, dy = px - pts[i - 1][0], py - pts[i - 1][1]
        else:
            dx, dy = pts[i + 1][0] - pts[i - 1][0], pts[i + 1][1] - pts[i - 1][1]
        ln = math.hypot(dx, dy) + 1e-6
        nx, ny = -dy / ln, dx / ln
        w = widths[i]
        left_side.append((px + nx * w, py + ny * w))
        right_side.append((px - nx * w, py - ny * w))
    poly = left_side + list(reversed(right_side))
    draw.polygon(poly, fill=fill)


def _draw_hand_wedge(draw, cx, cy, angle, r0, r1, w_base, bend, seed, fill):
    """Draw a short, crisp, hand-drawn irregular wedge tapering outward to a sharp point."""
    steps = 10
    pts = []
    widths = []
    for i in range(steps + 1):
        t = i / steps
        r = r0 + (r1 - r0) * t
        ang = angle + bend * (t * t) * 0.18 + 0.018 * math.sin(t * math.pi * 2.5 + seed)
        pts.append((cx + math.cos(ang) * r, cy + math.sin(ang) * r))
        # Wedge profile: thickest near inner base (t ~ 0.12), sharp point at outer tip (t = 1)
        if t < 0.12:
            w = w_base * (0.45 + 0.55 * (t / 0.12))
        else:
            u = (t - 0.12) / 0.88
            w = w_base * ((1.0 - u) ** 1.35)
        widths.append(max(0.4, w))
    _draw_tapered_stroke(draw, pts, widths, fill)


def generate_impact_frames():
    frames = []
    size = 128
    ss = 4
    s = size * ss
    cx = cy = s * 0.5

    # 7 genuinely irregular angles, varied lengths & varied thicknesses (no flower symmetry)
    wedges = [
        ( -32,  0.0, 1.15, 17.0,  0.25),
        (  14, 14.0, 0.72,  8.5, -0.18),
        (  64,  6.0, 1.02, 13.5,  0.22),
        ( 128, 18.0, 0.88, 10.5, -0.26),
        ( 172,  4.0, 1.18, 18.0,  0.16),
        ( 224, 16.0, 0.68,  7.5, -0.20),
        ( 286,  8.0, 0.96, 13.0,  0.20),
    ]

    for fi in range(4):
        mask_core = Image.new("L", (s, s), 0)
        dc = ImageDraw.Draw(mask_core)

        if fi == 0:
            # Frame 0: Tight sudden impact — 6 short bold wedges snapping outward
            for idx, (deg, roff, lsc, w0, bend) in enumerate(wedges):
                if idx == 5:
                    continue
                ang = math.radians(deg)
                r0 = 26.0 + roff * 0.7
                r1 = r0 + (62.0 + 42.0 * lsc)
                _draw_hand_wedge(dc, cx, cy, ang, r0, r1, w0 * 1.12, bend, idx * 1.9, 250)

        elif fi == 1:
            # Frame 1: Peak punch — all 7 irregular wedges at full snappy extension
            for idx, (deg, roff, lsc, w0, bend) in enumerate(wedges):
                ang = math.radians(deg + (3 if idx % 2 == 0 else -2))
                r0 = 58.0 + roff * 1.1
                r1 = min(232.0, r0 + (78.0 + 54.0 * lsc))
                _draw_hand_wedge(dc, cx, cy, ang, r0, r1, w0 * 1.05, bend * 1.1, idx * 2.3, 255)

        elif fi == 2:
            # Frame 2: Snapping outward — shorter, thinner detached wedges + 2 tiny splinters
            for idx, (deg, roff, lsc, w0, bend) in enumerate(wedges):
                ang = math.radians(deg + (5 if idx % 2 == 0 else -3))
                r0 = 114.0 + roff * 1.0
                r1 = min(236.0, r0 + (54.0 + 36.0 * lsc))
                _draw_hand_wedge(dc, cx, cy, ang, r0, r1, w0 * 0.74, bend * 1.2, idx * 2.7, 225)
            for deg, r0, ln in [(96, 152, 34), (332, 160, 28)]:
                _draw_hand_wedge(dc, cx, cy, math.radians(deg), r0, r0 + ln, 6.2, 0.15, deg, 200)

        else:
            # Frame 3: Residual outer tips fading cleanly
            for idx, (deg, roff, lsc, w0, bend) in enumerate(wedges):
                if idx in (1, 5):
                    continue
                ang = math.radians(deg + (6 if idx % 2 == 0 else -4))
                r0 = 162.0 + roff * 0.8
                r1 = min(238.0, r0 + (34.0 + 22.0 * lsc))
                _draw_hand_wedge(dc, cx, cy, ang, r0, r1, w0 * 0.48, bend * 1.25, idx * 3.1, 155)

        alpha = np.asarray(mask_core, dtype=np.float32) / 255.0
        c_ink = np.array([0.99, 0.965, 0.905], dtype=np.float32)
        rgb = np.where(alpha[..., None] > 1e-4, c_ink[None, None, :], 0.0)
        rgba = np.concatenate([rgb, alpha[..., None]], axis=-1)
        frames.append(downsample_ssaa(rgba, ss))

    return frames


# ---------------------------------------------------------------------------
# Atlas packing + QA inspection sheets
# ---------------------------------------------------------------------------
def build_atlas():
    sprites = {}

    # 3D Blender sprites (2x -> 1x premultiplied box downsample)
    sprites["clod"] = [
        load_and_downsample_premul(os.path.join(RAW_DIR, f"clod_{i}.png"), (64, 64))
        for i in range(6)
    ]
    sprites["star"] = [
        load_and_downsample_premul(os.path.join(RAW_DIR, f"star_{i}.png"), (64, 64))
        for i in range(8)
    ]
    sprites["blade"] = [
        load_and_downsample_premul(os.path.join(RAW_DIR, f"blade_{i}.png"), (48, 48))
        for i in range(4)
    ]
    sprites["petal"] = [
        load_and_downsample_premul(os.path.join(RAW_DIR, f"petal_{i}.png"), (32, 32))
        for i in range(2)
    ]

    # Procedural 2D FX sprites
    sprites["puff"] = generate_puff_frames()
    sprites["glint"] = [generate_glint()]
    sprites["impact"] = generate_impact_frames()

    # Pack into 1024x512 RGBA atlas with >=4px transparent gutters between all frames
    atlas = Image.new("RGBA", (1024, 512), (0, 0, 0, 0))
    manifest = {}

    def place_list(name, coords):
        manifest[name] = []
        for im, (x, y) in zip(sprites[name], coords):
            w, h = im.size
            atlas.paste(im, (x, y))
            manifest[name].append([x, y, w, h])

    # Left half (x=4..528): 128x128 sprites (puff 8 frames, impact 4 frames)
    place_list("puff", [
        (4, 4), (136, 4), (268, 4), (400, 4),
        (4, 136), (136, 136), (268, 136), (400, 136),
    ])
    place_list("impact", [
        (4, 268), (136, 268), (268, 268), (400, 268),
    ])

    # Right half (x=536..1020): 64x64, 48x48, 32x32 sprites
    place_list("star", [
        (536, 4), (604, 4), (672, 4), (740, 4),
        (536, 72), (604, 72), (672, 72), (740, 72),
    ])
    place_list("glint", [(812, 4)])
    place_list("clod", [
        (536, 144), (604, 144), (672, 144), (740, 144), (808, 144), (876, 144),
    ])
    place_list("blade", [
        (536, 216), (588, 216), (640, 216), (692, 216),
    ])
    place_list("petal", [
        (748, 216), (784, 216),
    ])

    out_png = os.path.join(OUT_DIR, "fx.png")
    out_json = os.path.join(OUT_DIR, "fx.json")
    atlas.save(out_png, optimize=True)
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    print(f"Wrote {out_png} ({atlas.size[0]}x{atlas.size[1]}, {os.path.getsize(out_png)} bytes)")
    print(f"Wrote {out_json}")

    # Generate QA comparison sheets (light, dark, meadow) with 2x zoom for small sprites
    make_qa_sheet(sprites, (248, 246, 240, 255), os.path.join(QA_DIR, "qa_light.png"), (40, 40, 40))
    make_qa_sheet(sprites, (26, 30, 40, 255), os.path.join(QA_DIR, "qa_dark.png"), (220, 220, 220))
    make_qa_sheet(sprites, (92, 118, 52, 255), os.path.join(QA_DIR, "qa_meadow.png"), (245, 242, 230))
    print(f"Wrote QA sheets in {QA_DIR}")


def make_qa_sheet(sprites, bg_rgba, out_path, label_rgb):
    """Compose all sprites cleanly onto a solid background (using true alpha_composite)
    with 2x magnification for <=64px sprites so edge quality is unmistakable."""
    W, H = 1120, 820
    canvas = Image.new("RGBA", (W, H), bg_rgba)
    draw = ImageDraw.Draw(canvas)

    rows = [
        ("clod (64px, shown 2x)", sprites["clod"], 2),
        ("star (64px, shown 2x)", sprites["star"], 2),
        ("blade (48px, 2x) + petal (32px, 2x) + glint (64px, 2x)",
         sprites["blade"] + sprites["petal"] + sprites["glint"], 2),
        ("puff (128px, 1x)", sprites["puff"], 1),
        ("impact (128px, 1x)", sprites["impact"], 1),
    ]

    y = 14
    for title, imgs, scale in rows:
        draw.text((14, y), title, fill=label_rgb)
        y += 16
        x = 14
        row_h = 0
        for im in imgs:
            if scale > 1:
                # Nearest-neighbor zoom so we inspect actual exact pixels & edges!
                disp = im.resize((im.width * scale, im.height * scale), Image.Resampling.NEAREST)
            else:
                disp = im
            canvas.alpha_composite(disp, (x, y))
            # Subtle thin corner ticks to show frame bounds without hiding edges
            x += disp.width + 8
            row_h = max(row_h, disp.height)
        y += row_h + 14

    canvas.convert("RGB").save(out_path)


if __name__ == "__main__":
    build_atlas()
