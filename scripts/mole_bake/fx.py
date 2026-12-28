"""Blender 5.3 headless script to bake 3D FX sprites for eye_cur.
Generates raw 2x-supersampled RGBA PNGs into wip/fx_raw/:
  - clod_0..5.png   (128x128 -> 64x64)
  - star_0..7.png   (128x128 -> 64x64)
  - blade_0..3.png  (96x96   -> 48x48)
  - petal_0..1.png  (64x64   -> 32x32)
Uses base.py lighting, AgX color management, and +Y camera orientation.
"""
import os
import sys
import math
import random
import argparse

BAKE_DIR = os.path.dirname(os.path.abspath(__file__))
if BAKE_DIR not in sys.path:
    sys.path.insert(0, BAKE_DIR)

import bpy
import bmesh
from mathutils import Vector, Matrix, Euler, noise
import base

RAW_DIR = os.path.join(BAKE_DIR, "wip", "fx_raw")
os.makedirs(RAW_DIR, exist_ok=True)


def set_in(node, name, val):
    if name in node.inputs:
        node.inputs[name].default_value = val


def find_node(nt, ntype):
    return next(n for n in nt.nodes if n.type == ntype)


def setup_fx_scene(px, samples):
    scene = base.reset()
    cam = base.setup(scene, width=px, height=px, samples=samples, transparent=True, engine='CYCLES')
    cam.location = (0.0, -10.0, 0.0)
    cam.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
    # Visible half-width/height at y=0 is 10 / 3.9 = 2.564 / 2 = 1.282
    scene.cycles.max_bounces = 6
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 4
    scene.cycles.transparent_max_bounces = 8
    scene.cycles.use_denoising = True
    try:
        scene.cycles.denoising_input_passes = 'RGB_ALBEDO_NORMAL'
    except Exception:
        pass
    # Keep CPU threads reasonable so other agents can share the machine
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = 8
    return scene, cam


def clear_fx_objects(scene):
    for obj in list(scene.objects):
        if obj.type in ('MESH', 'CURVE'):
            bpy.data.objects.remove(obj, do_unlink=True)
    for m in list(bpy.data.meshes):
        if m.users == 0:
            bpy.data.meshes.remove(m)
    for c in list(bpy.data.curves):
        if c.users == 0:
            bpy.data.curves.remove(c)


# ---------------------------------------------------------------------------
# 1. CLOD: 6 organic soil clods with displaced loam texture & tiny rootlets
# ---------------------------------------------------------------------------
def make_soil_material():
    mat = bpy.data.materials.new("SoilClod")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = find_node(nt, 'BSDF_PRINCIPLED')

    tc = nt.nodes.new('ShaderNodeTexCoord')
    n_macro = nt.nodes.new('ShaderNodeTexNoise')
    n_macro.inputs['Scale'].default_value = 3.2
    n_macro.inputs['Detail'].default_value = 8.0
    n_macro.inputs['Roughness'].default_value = 0.68

    n_micro = nt.nodes.new('ShaderNodeTexNoise')
    n_micro.inputs['Scale'].default_value = 18.0
    n_micro.inputs['Detail'].default_value = 10.0
    n_micro.inputs['Roughness'].default_value = 0.72

    vor = nt.nodes.new('ShaderNodeTexVoronoi')
    vor.feature = 'F1'
    vor.inputs['Scale'].default_value = 12.0

    # Color ramp: rich dark loam -> warm sienna/umber -> sunlit dry earth grit
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    elts = ramp.color_ramp.elements
    elts[0].position = 0.20
    elts[0].color = (0.048, 0.025, 0.012, 1.0)
    elts[1].position = 0.76
    elts[1].color = (0.24, 0.135, 0.068, 1.0)
    e_mid = ramp.color_ramp.elements.new(0.48)
    e_mid.color = (0.12, 0.064, 0.030, 1.0)

    # Subtle AO darkening in soil crevices
    ao = nt.nodes.new('ShaderNodeAmbientOcclusion')
    ao.samples = 8
    ao.inputs['Distance'].default_value = 0.35

    mix_ao = nt.nodes.new('ShaderNodeMix')
    mix_ao.data_type = 'RGBA'
    mix_ao.blend_type = 'MULTIPLY'
    mix_ao.inputs['Factor'].default_value = 0.60

    # Combine micro noise & voronoi for crisp granular soil bump
    mix_bump = nt.nodes.new('ShaderNodeMix')
    mix_bump.data_type = 'FLOAT'
    mix_bump.inputs['Factor'].default_value = 0.50

    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.90
    bump.inputs['Distance'].default_value = 0.075

    # Roughness variation (mostly matte soil, tiny damp mineral flecks)
    rough_ramp = nt.nodes.new('ShaderNodeValToRGB')
    rough_ramp.color_ramp.elements[0].position = 0.25
    rough_ramp.color_ramp.elements[0].color = (0.72, 0.72, 0.72, 1.0)
    rough_ramp.color_ramp.elements[1].position = 0.75
    rough_ramp.color_ramp.elements[1].color = (0.96, 0.96, 0.96, 1.0)

    nt.links.new(tc.outputs['Object'], n_macro.inputs['Vector'])
    nt.links.new(tc.outputs['Object'], n_micro.inputs['Vector'])
    nt.links.new(tc.outputs['Object'], vor.inputs['Vector'])

    nt.links.new(n_macro.outputs['Fac'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], mix_ao.inputs[6])   # A
    nt.links.new(ao.outputs['AO'], mix_ao.inputs[7])        # B
    nt.links.new(mix_ao.outputs[2], bsdf.inputs['Base Color'])

    nt.links.new(n_micro.outputs['Fac'], rough_ramp.inputs['Fac'])
    nt.links.new(rough_ramp.outputs['Color'], bsdf.inputs['Roughness'])

    nt.links.new(n_micro.outputs['Fac'], mix_bump.inputs[2])  # A
    nt.links.new(vor.outputs['Distance'], mix_bump.inputs[3]) # B
    nt.links.new(mix_bump.outputs[0], bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])

    set_in(bsdf, 'Specular IOR Level', 0.28)
    return mat


def make_root_material():
    mat = bpy.data.materials.new("SoilRoot")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = find_node(nt, 'BSDF_PRINCIPLED')
    set_in(bsdf, 'Base Color', (0.34, 0.22, 0.10, 1.0))
    set_in(bsdf, 'Roughness', 0.72)
    set_in(bsdf, 'Subsurface Weight', 0.15)
    return mat


def build_clod(scene, variant_idx, soil_mat, root_mat):
    rng = random.Random(101 + variant_idx * 37)
    seed_off = Vector((variant_idx * 7.3 + 1.1, variant_idx * 4.7 + 2.3, variant_idx * 9.1 + 0.5))

    # Distinct aspect ratios for 6 recognizable silhouettes
    aspects = [
        (1.05, 0.92, 0.88),  # 0: chunky lump
        (1.22, 0.82, 0.68),  # 1: elongated clod
        (0.86, 0.95, 1.12),  # 2: upright jagged crumb
        (1.18, 0.85, 0.78),  # 3: twin-lobed clump
        (0.96, 0.88, 0.94),  # 4: rugged faceted clod
        (1.12, 0.78, 0.82),  # 5: oblique torn dirt chunk
    ]
    ax, ay, az = aspects[variant_idx % len(aspects)]

    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=4, radius=0.72)

    # Displace vertices with multi-scale 3D noise for authentic crumbly soil
    for v in bm.verts:
        p = v.co.copy()
        n = p.normalized()
        # Large lobe deformation
        d1 = noise.fractal(n * 1.45 + seed_off, 0.75, 2.0, 3)
        # Medium crumbly clods
        d2 = noise.fractal(n * 3.4 + seed_off * 1.7, 0.65, 2.1, 4)
        # Fine grit & flat broken soil facets
        d3 = noise.noise(n * 7.5 + seed_off * 2.3)
        # Subtle twin-lobe pinch for variant 3
        pinch = 0.0
        if variant_idx == 3:
            pinch = -0.18 * math.exp(-((n.x) ** 2) * 8.0)

        disp = 1.0 + 0.30 * d1 + 0.14 * d2 + 0.045 * d3 + pinch
        v.co = Vector((p.x * ax * disp, p.y * ay * disp, p.z * az * disp))

    # Normalize bounding size so every clod fills ~72% of the sprite cleanly
    max_r = max((Vector((v.co.x, 0.0, v.co.z)).length for v in bm.verts), default=1.0)
    scale = 0.84 / max_r
    for v in bm.verts:
        v.co *= scale

    mesh = bpy.data.meshes.new(f"Clod_{variant_idx}")
    bm.to_mesh(mesh)
    bm.free()

    # Smooth shading with micro-facets via bump
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    obj = bpy.data.objects.new(f"Clod_{variant_idx}", mesh)
    obj.data.materials.append(soil_mat)
    scene.collection.objects.link(obj)

    # Add 2-4 tiny organic rootlets poking out from the clod
    n_roots = rng.randint(2, 4)
    root_objs = []
    for r_i in range(n_roots):
        curve_data = bpy.data.curves.new(f"Root_{variant_idx}_{r_i}", 'CURVE')
        curve_data.dimensions = '3D'
        curve_data.bevel_depth = rng.uniform(0.016, 0.024)
        curve_data.bevel_resolution = 2
        curve_data.resolution_u = 6

        spline = curve_data.splines.new('POLY')
        pts = 5
        spline.points.add(pts - 1)

        # Pick an outward direction biased toward the silhouette plane (X-Z) so roots read clearly
        ang = rng.uniform(0, math.tau)
        dir_v = Vector((math.cos(ang), rng.uniform(-0.30, 0.20), math.sin(ang))).normalized()
        start = dir_v * rng.uniform(0.42, 0.56)
        cur = start.copy()
        for k in range(pts):
            t = k / (pts - 1)
            spline.points[k].co = (cur.x, cur.y, cur.z, 1.0)
            spline.points[k].radius = max(0.18, 1.0 - 0.82 * t)
            jitter = Vector((rng.uniform(-0.09, 0.09), rng.uniform(-0.05, 0.05), rng.uniform(-0.09, 0.09)))
            step = (dir_v * 0.095 + jitter)
            cur = cur + step

        r_obj = bpy.data.objects.new(f"Root_{variant_idx}_{r_i}", curve_data)
        r_obj.data.materials.append(root_mat)
        scene.collection.objects.link(r_obj)
        root_objs.append(r_obj)

    return [obj] + root_objs


# ---------------------------------------------------------------------------
# 2. STAR: Worn matte antique brass/wood-like 5-pointed star spinning 8 frames
# ---------------------------------------------------------------------------
def make_star_material():
    mat = bpy.data.materials.new("WornMatteStar")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = find_node(nt, 'BSDF_PRINCIPLED')

    tc = nt.nodes.new('ShaderNodeTexCoord')
    n_wear = nt.nodes.new('ShaderNodeTexNoise')
    n_wear.inputs['Scale'].default_value = 6.5
    n_wear.inputs['Detail'].default_value = 8.0
    n_wear.inputs['Roughness'].default_value = 0.65

    # Fine brushed/scratched patina
    mapping = nt.nodes.new('ShaderNodeMapping')
    mapping.inputs['Scale'].default_value = (14.0, 4.0, 14.0)
    n_grain = nt.nodes.new('ShaderNodeTexNoise')
    n_grain.inputs['Scale'].default_value = 5.0
    n_grain.inputs['Detail'].default_value = 6.0

    # Muted worn antique brass (no neon, no candy yellow)
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].position = 0.22
    ramp.color_ramp.elements[0].color = (0.36, 0.22, 0.07, 1.0)   # tarnished dark brass
    ramp.color_ramp.elements[1].position = 0.78
    ramp.color_ramp.elements[1].color = (0.76, 0.54, 0.18, 1.0)   # worn warm antique brass

    ao = nt.nodes.new('ShaderNodeAmbientOcclusion')
    ao.samples = 8
    ao.inputs['Distance'].default_value = 0.35

    mix_ao = nt.nodes.new('ShaderNodeMix')
    mix_ao.data_type = 'RGBA'
    mix_ao.blend_type = 'MULTIPLY'
    mix_ao.inputs['Factor'].default_value = 0.50

    # Matte worn roughness: 0.42 .. 0.68 (no shiny plastic coat!)
    r_ramp = nt.nodes.new('ShaderNodeValToRGB')
    r_ramp.color_ramp.elements[0].position = 0.25
    r_ramp.color_ramp.elements[0].color = (0.42, 0.42, 0.42, 1.0)
    r_ramp.color_ramp.elements[1].position = 0.78
    r_ramp.color_ramp.elements[1].color = (0.68, 0.68, 0.68, 1.0)

    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.22
    bump.inputs['Distance'].default_value = 0.015

    nt.links.new(tc.outputs['Object'], n_wear.inputs['Vector'])
    nt.links.new(tc.outputs['Object'], mapping.inputs['Vector'])
    nt.links.new(mapping.outputs['Vector'], n_grain.inputs['Vector'])

    nt.links.new(n_wear.outputs['Fac'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], mix_ao.inputs[6])
    nt.links.new(ao.outputs['AO'], mix_ao.inputs[7])
    nt.links.new(mix_ao.outputs[2], bsdf.inputs['Base Color'])

    nt.links.new(n_wear.outputs['Fac'], r_ramp.inputs['Fac'])
    nt.links.new(r_ramp.outputs['Color'], bsdf.inputs['Roughness'])

    nt.links.new(n_grain.outputs['Fac'], bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])

    set_in(bsdf, 'Metallic', 0.72)
    set_in(bsdf, 'Coat Weight', 0.0)
    return mat


def build_star(scene, star_mat):
    """Build a plump, rounded 5-pointed worn-brass star centered at origin, facing -Y."""
    bm = bmesh.new()

    n_pts = 5
    r_outer = 1.12
    r_inner = 0.41
    z_center = 0.40   # plump center thickness (along Y axis since camera looks along +Y)
    z_valley = 0.14   # soft puffed valley thickness
    z_tip = 0.08      # rounded tip thickness

    # Front (-Y) and Back (+Y) center poles
    v_front = bm.verts.new((0.0, -z_center, 0.0))
    v_back = bm.verts.new((0.0, z_center, 0.0))

    # Build 2 rings: outer silhouette ring (10 verts at Y=0) + mid-ridge rings on front & back
    rim_verts = []
    front_mid = []
    back_mid = []

    for i in range(n_pts * 2):
        # Start pointing straight up (+Z) with subtle hand-crafted asymmetry
        ang = math.pi / 2.0 + i * (math.pi / n_pts) + 0.025 * math.sin(i * 2.3)
        is_tip = (i % 2 == 0)
        r = (r_outer + 0.03 * math.cos(i * 1.7)) if is_tip else (r_inner + 0.015 * math.sin(i * 1.9))
        x = math.cos(ang) * r
        z = math.sin(ang) * r
        rim_verts.append(bm.verts.new((x, 0.0, z)))

        rm = r * (0.64 if is_tip else 0.72)
        ym = (z_tip * 2.4 if is_tip else z_valley * 1.65)
        front_mid.append(bm.verts.new((math.cos(ang) * rm, -ym, math.sin(ang) * rm)))
        back_mid.append(bm.verts.new((math.cos(ang) * rm, ym, math.sin(ang) * rm)))

    m = n_pts * 2
    for i in range(m):
        j = (i + 1) % m
        # Front cap
        bm.faces.new((v_front, front_mid[i], front_mid[j]))
        bm.faces.new((front_mid[i], rim_verts[i], rim_verts[j], front_mid[j]))
        # Back cap
        bm.faces.new((v_back, back_mid[j], back_mid[i]))
        bm.faces.new((back_mid[j], rim_verts[j], rim_verts[i], back_mid[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new("StarMesh")
    bm.to_mesh(mesh)
    bm.free()

    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    obj = bpy.data.objects.new("DizzyStar", mesh)
    obj.data.materials.append(star_mat)
    scene.collection.objects.link(obj)

    sub = obj.modifiers.new("Subsurf", 'SUBSURF')
    sub.levels = 2
    sub.render_levels = 2
    return obj


# ---------------------------------------------------------------------------
# 3. BLADE: 4 cut grass blades with sunlit golden-green gradient & midrib
# ---------------------------------------------------------------------------
def make_grass_material():
    mat = bpy.data.materials.new("GrassBlade")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = find_node(nt, 'BSDF_PRINCIPLED')

    tc = nt.nodes.new('ShaderNodeTexCoord')
    sep = nt.nodes.new('ShaderNodeSeparateXYZ')
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    # Base (UV.y = 0) richer meadow green -> Tip (UV.y = 1) sunlit golden-green
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = (0.045, 0.21, 0.028, 1.0)
    ramp.color_ramp.elements[1].position = 1.0
    ramp.color_ramp.elements[1].color = (0.30, 0.52, 0.065, 1.0)
    e_mid = ramp.color_ramp.elements.new(0.55)
    e_mid.color = (0.12, 0.34, 0.042, 1.0)

    # Subtle fibrous longitudinal bump
    mapping = nt.nodes.new('ShaderNodeMapping')
    mapping.inputs['Scale'].default_value = (18.0, 2.0, 1.0)
    tex_n = nt.nodes.new('ShaderNodeTexNoise')
    tex_n.inputs['Scale'].default_value = 4.0
    tex_n.inputs['Detail'].default_value = 5.0
    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.18
    bump.inputs['Distance'].default_value = 0.01

    nt.links.new(tc.outputs['UV'], sep.inputs['Vector'])
    nt.links.new(sep.outputs['Y'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], bsdf.inputs['Base Color'])

    nt.links.new(tc.outputs['UV'], mapping.inputs['Vector'])
    nt.links.new(mapping.outputs['Vector'], tex_n.inputs['Vector'])
    nt.links.new(tex_n.outputs['Fac'], bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])

    set_in(bsdf, 'Roughness', 0.46)
    set_in(bsdf, 'Specular IOR Level', 0.30)
    set_in(bsdf, 'Subsurface Weight', 0.18)
    set_in(bsdf, 'Subsurface Radius', (0.30, 0.85, 0.12))
    set_in(bsdf, 'Subsurface Scale', 0.04)
    return mat


def build_blade(scene, variant_idx, grass_mat):
    """Build 1 of 4 curved, V-folded cut grass blades with diagonal cut base."""
    configs = [
        # (length, base_w, curve_x, curve_y, twist, tilt_z, s_wave)
        (1.85, 0.24,  0.42, -0.15,  0.35, -0.35, 0.0),
        (1.75, 0.26, -0.48,  0.18, -0.45,  0.42, 0.12),
        (1.55, 0.29,  0.28, -0.22,  0.22, -0.15, -0.10),
        (1.90, 0.22, -0.36, -0.12,  0.55,  0.20, 0.18),
    ]
    length, base_w, cx, cy, twist, tilt_z, s_wave = configs[variant_idx % len(configs)]

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    segs = 14
    rows = []

    for i in range(segs + 1):
        t = i / segs
        # Width tapers gracefully to a point at t=1; diagonal cut at base
        w = base_w * (1.0 - t ** 1.45)
        w = max(w, 0.008)
        # Centerline curve
        px = cx * (t ** 1.7) + s_wave * math.sin(t * math.pi * 1.5)
        py = cy * (t ** 1.5)
        pz = (t - 0.5) * length
        ang = twist * t

        # 3 verts across width: left, center (V-fold midrib), right
        fold = 0.045 * (1.0 - 0.6 * t)
        cut_slant = (0.10 * (1.0 - t)) if i == 0 else 0.0

        local_pts = [
            Vector((-w, fold, -cut_slant)),
            Vector((0.0, -fold * 0.6, 0.0)),
            Vector((w, fold, cut_slant)),
        ]
        rot = Matrix.Rotation(ang, 3, 'Z')
        row = []
        for lp in local_pts:
            rp = rot @ lp
            row.append(bm.verts.new((px + rp.x, py + rp.y, pz + rp.z)))
        rows.append((t, row))

    for i in range(segs):
        t0, r0 = rows[i]
        t1, r1 = rows[i + 1]
        for c in range(2):
            f = bm.faces.new((r0[c], r0[c + 1], r1[c + 1], r1[c]))
            u0, u1 = c * 0.5, (c + 1) * 0.5
            uvs = [(u0, t0), (u1, t0), (u1, t1), (u0, t1)]
            for loop, uv in zip(f.loops, uvs):
                loop[uv_layer].uv = uv

    # Center bounding box in X-Z so blade sits cleanly in frame
    xs = [v.co.x for v in bm.verts]
    zs = [v.co.z for v in bm.verts]
    cx0 = 0.5 * (min(xs) + max(xs))
    cz0 = 0.5 * (min(zs) + max(zs))
    for v in bm.verts:
        v.co.x -= cx0
        v.co.z -= cz0

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(f"Blade_{variant_idx}")
    bm.to_mesh(mesh)
    bm.free()
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))

    obj = bpy.data.objects.new(f"Blade_{variant_idx}", mesh)
    obj.rotation_euler = Euler((0.08, tilt_z, 0.0), 'XYZ')
    obj.data.materials.append(grass_mat)
    scene.collection.objects.link(obj)

    sol = obj.modifiers.new("Solidify", 'SOLIDIFY')
    sol.thickness = 0.025
    sol.offset = 0.0
    return obj


# ---------------------------------------------------------------------------
# 4. PETAL: 2 wildflower petals (warm cream daisy + soft peach-blush petal)
# ---------------------------------------------------------------------------
def make_petal_material(variant_idx):
    mat = bpy.data.materials.new(f"Petal_{variant_idx}")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = find_node(nt, 'BSDF_PRINCIPLED')

    tc = nt.nodes.new('ShaderNodeTexCoord')
    sep = nt.nodes.new('ShaderNodeSeparateXYZ')
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    if variant_idx == 0:
        # Warm cream-white daisy petal with sunny buttercup yellow base
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = (0.94, 0.68, 0.12, 1.0)
        ramp.color_ramp.elements[1].position = 0.62
        ramp.color_ramp.elements[1].color = (0.98, 0.94, 0.80, 1.0)
        sss_rad = (1.0, 0.85, 0.42)
    else:
        # Soft wildflower coral-peach petal
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = (0.86, 0.34, 0.22, 1.0)
        ramp.color_ramp.elements[1].position = 0.70
        ramp.color_ramp.elements[1].color = (0.98, 0.72, 0.60, 1.0)
        sss_rad = (1.0, 0.55, 0.42)

    nt.links.new(tc.outputs['UV'], sep.inputs['Vector'])
    nt.links.new(sep.outputs['Y'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], bsdf.inputs['Base Color'])

    set_in(bsdf, 'Roughness', 0.52)
    set_in(bsdf, 'Subsurface Weight', 0.28)
    set_in(bsdf, 'Subsurface Radius', sss_rad)
    set_in(bsdf, 'Subsurface Scale', 0.04)
    return mat


def build_petal(scene, variant_idx, petal_mat):
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")

    segs_u = 6
    segs_v = 10
    rows = []
    for iv in range(segs_v + 1):
        v = iv / segs_v
        # Teardrop / ovate wildflower petal profile
        if variant_idx == 0:
            # Slender daisy-like petal
            w = 0.56 * math.sin(v * math.pi) ** 0.72 * (0.45 + 0.65 * v)
            length = 1.65
            curl = 0.28
        else:
            # Rounder heart-ish meadow blossom petal
            w = 0.78 * math.sin(v * math.pi) ** 0.62 * (0.4 + 0.75 * v)
            length = 1.48
            curl = 0.34

        row = []
        for iu in range(segs_u + 1):
            u = iu / segs_u
            su = (u - 0.5) * 2.0  # -1..1
            x = su * w
            z = (v - 0.5) * length
            # Gentle cup across width + backward curl along length
            cup = 0.16 * (su ** 2) * math.sin(v * math.pi)
            arch = curl * ((v - 0.45) ** 2)
            # Slight notch at tip for variant 1
            if variant_idx == 1 and v > 0.85:
                z -= 0.08 * (1.0 - abs(su)) * ((v - 0.85) / 0.15)
            y = cup - arch
            row.append(bm.verts.new((x, y, z)))
        rows.append((v, row))

    for iv in range(segs_v):
        v0, r0 = rows[iv]
        v1, r1 = rows[iv + 1]
        for iu in range(segs_u):
            f = bm.faces.new((r0[iu], r0[iu + 1], r1[iu + 1], r1[iu]))
            u0, u1 = iu / segs_u, (iu + 1) / segs_u
            for loop, uv in zip(f.loops, [(u0, v0), (u1, v0), (u1, v1), (u0, v1)]):
                loop[uv_layer].uv = uv

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(f"Petal_{variant_idx}")
    bm.to_mesh(mesh)
    bm.free()
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))

    obj = bpy.data.objects.new(f"Petal_{variant_idx}", mesh)
    if variant_idx == 0:
        obj.rotation_euler = Euler((0.25, -0.35, 0.18), 'XYZ')
    else:
        obj.rotation_euler = Euler((-0.22, 0.38, -0.25), 'XYZ')
    obj.data.materials.append(petal_mat)
    scene.collection.objects.link(obj)

    sol = obj.modifiers.new("Solidify", 'SOLIDIFY')
    sol.thickness = 0.03
    return obj


# ---------------------------------------------------------------------------
# Main render dispatcher
# ---------------------------------------------------------------------------
def render_group(group, samples):
    if group == "clod":
        scene, _ = setup_fx_scene(128, samples)
        soil_mat = make_soil_material()
        root_mat = make_root_material()
        for i in range(6):
            clear_fx_objects(scene)
            build_clod(scene, i, soil_mat, root_mat)
            scene.render.filepath = os.path.join(RAW_DIR, f"clod_{i}.png")
            bpy.ops.render.render(write_still=True)

    elif group == "star":
        scene, _ = setup_fx_scene(128, samples)
        star_mat = make_star_material()
        star = build_star(scene, star_mat)
        for i in range(8):
            ang = i * (math.tau / 8.0)
            # Spin around Z with gentle forward tilt and lively wobble so edge-on frames still gleam
            star.rotation_euler = Euler((
                math.radians(16.0) + math.radians(6.0) * math.cos(ang),
                math.radians(10.0) * math.sin(ang),
                ang,
            ), 'XYZ')
            scene.render.filepath = os.path.join(RAW_DIR, f"star_{i}.png")
            bpy.ops.render.render(write_still=True)

    elif group == "blade":
        scene, _ = setup_fx_scene(96, samples)
        grass_mat = make_grass_material()
        for i in range(4):
            clear_fx_objects(scene)
            build_blade(scene, i, grass_mat)
            scene.render.filepath = os.path.join(RAW_DIR, f"blade_{i}.png")
            bpy.ops.render.render(write_still=True)

    elif group == "petal":
        scene, _ = setup_fx_scene(64, samples)
        for i in range(2):
            clear_fx_objects(scene)
            petal_mat = make_petal_material(i)
            build_petal(scene, i, petal_mat)
            scene.render.filepath = os.path.join(RAW_DIR, f"petal_{i}.png")
            bpy.ops.render.render(write_still=True)


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument("--samples", type=int, default=24)
    parser.add_argument("--only", type=str, default="clod,star,blade,petal")
    args = parser.parse_args(argv)

    groups = [g.strip() for g in args.only.split(",") if g.strip()]
    for g in groups:
        render_group(g, args.samples)


if __name__ == "__main__":
    main()
