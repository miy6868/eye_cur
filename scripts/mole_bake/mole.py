"""두더지. blender -b --factory-startup -P mole.py -- <normal|gold> <프레임들 0,3,12> [px] [샘플] [출력폴더]"""
import bpy, sys, os, math, time
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.kdtree import KDTree
H = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, H)
import base
a = sys.argv[sys.argv.index('--') + 1:]
KIND = a[0]; FR = [int(i) for i in a[1].split(',')]
PX = int(a[2]) if len(a) > 2 else 512; SPP = int(a[3]) if len(a) > 3 else 32
OUT = a[4] if len(a) > 4 else H + '/out/mole'
GOLD = KIND == 'gold'; rng = np.random.default_rng(7)
A = np.array; sm = lambda e0, e1, x: (lambda t: t * t * (3 - 2 * t))(np.clip((x - e0) / (e1 - e0), 0, 1))
g2 = lambda dx, sx, dz, sz: np.exp(-(dx / sx) ** 2 - (dz / sz) ** 2)
mix = lambda p, q, t: p * (1 - t[:, None]) + q * t[:, None]

# ── 도형 (모두 구멍 중심 기준 좌표: x 오른쪽, -y 카메라 쪽, z 위) ──
def grid_faces(nu, nv, wrap):
    i, j = np.meshgrid(np.arange(nv - 1), np.arange(nu if wrap else nu - 1), indexing='ij'); k = (j + 1) % nu
    return np.stack([i * nu + j, i * nu + k, (i + 1) * nu + k, (i + 1) * nu + j], -1).reshape(-1, 4)
def ell(c, r, nu=40, nv=24, e=1.0, rot=None):
    u, v = np.meshgrid(np.linspace(0, 2 * np.pi, nu, endpoint=False), np.linspace(-np.pi / 2 + .01, np.pi / 2 - .01, nv))
    f = lambda x: np.sign(x) * np.abs(x) ** e
    p = np.stack([f(np.cos(v)) * f(np.cos(u)), f(np.cos(v)) * f(np.sin(u)), f(np.sin(v))], -1).reshape(-1, 3) * A(r)
    if rot is not None: p = p @ A(rot).T
    return p + A(c), grid_faces(nu, nv, True)
def tube(pts, r, n=10):
    p = A(pts, float); t = np.gradient(p, axis=0); t /= np.linalg.norm(t, axis=1)[:, None]
    s = np.cross(t, A([0, 1., .01])); s /= np.linalg.norm(s, axis=1)[:, None]; b = np.cross(t, s)
    r = np.broadcast_to(r, len(p)); an = np.linspace(0, 2 * np.pi, n, endpoint=False)
    v = p[:, None] + r[:, None, None] * (np.cos(an)[None, :, None] * s[:, None] + np.sin(an)[None, :, None] * b[:, None])
    return v.reshape(-1, 3), grid_faces(n, len(p), True)
def join(parts):
    o = 0; V = []; F = []
    for v, f in parts: V.append(v); F.append(f + o); o += len(v)
    return np.concatenate(V), np.concatenate(F)
def towards(d):   # +Z 를 d 로 돌리는 행렬
    return A(Vector(d).to_track_quat('Z', 'Y').to_matrix())

scene = base.reset(); base.setup(scene, PX, PX, SPP, True); base.frame_sprite(scene, 4, PX)
for o in scene.objects:
    if o.name == 'Sun': o.data.energy, o.data.color = 7.5, (1, .60, .25)
    if o.name == 'Key': o.data.energy = 2.9
scene.world.node_tree.nodes['Background'].inputs[1].default_value = .42 if 'Background' in scene.world.node_tree.nodes else .7; scene.cycles.max_bounces = 8
ORG = A(base.HOLES[4])

def make_mesh(name, v, f, mat, col=None, dirt=0.):
    me = bpy.data.meshes.new(name); me.from_pydata((v + ORG).tolist(), [], f.tolist()); me.shade_smooth()
    if col is not None:
        at = me.attributes.new('Col', 'FLOAT_COLOR', 'POINT')
        at.data.foreach_set('color', np.c_[np.broadcast_to(col, (len(v), 3)), np.broadcast_to(dirt, len(v))].astype('f').ravel())
    if mat: me.materials.append(mat)
    o = bpy.data.objects.new(name, me); scene.collection.objects.link(o); FRAME.append(o); return o
FRAME = []
def remesh(v, f, vox, it, dec=None):
    o = make_mesh('tmp', v, f, None); m = o.modifiers.new('r', 'REMESH'); m.mode = 'VOXEL'; m.voxel_size = vox
    m = o.modifiers.new('s', 'SMOOTH'); m.factor = .5; m.iterations = it
    e = o.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
    n = len(e.vertices); V = np.empty(n * 3, 'f'); e.vertices.foreach_get('co', V); V = V.reshape(-1, 3).astype(float) - ORG
    F = A([list(p.vertices) + [p.vertices[-1]] * (4 - len(p.vertices)) for p in e.polygons])
    bpy.data.objects.remove(o); FRAME.clear(); return V, F

# ── 재질 ──
def principled(name, color=None, **kw):
    m = bpy.data.materials.new(name); m.use_nodes = True; nt = m.node_tree
    b = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED')
    if color is None:
        at = nt.nodes.new('ShaderNodeAttribute'); at.attribute_name = 'Col'; nt.links.new(at.outputs['Color'], b.inputs['Base Color'])
        for key, lo, hi in (('Roughness', kw['Roughness'], .95), ('Coat Weight', kw.get('Coat_Weight', 0), 0)):   # 흙(알파)이 묻으면 광택이 죽는다
            mr = nt.nodes.new('ShaderNodeMapRange'); nt.links.new(at.outputs['Alpha'], mr.inputs['Value'])
            mr.inputs['To Min'].default_value = lo; mr.inputs['To Max'].default_value = hi; nt.links.new(mr.outputs['Result'], b.inputs[key])
    else: b.inputs['Base Color'].default_value = (*color, 1)
    for k, v in kw.items(): b.inputs[k.replace('_', ' ')].default_value = v
    return m
SSS = dict(Subsurface_Weight=.45, Subsurface_Radius=(1, .35, .25), Subsurface_Scale=.07)
M_SKIN = principled('skin', None, Roughness=.75)
M_PAW = principled('paw', None, Roughness=.58, **SSS)
def skinbump(m, scale, dist):
    nt = m.node_tree; b = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED'); tc = nt.nodes.new('ShaderNodeTexCoord'); prev = None
    for S, st, kind in ((scale, .55, 'ShaderNodeTexVoronoi'), (scale * .28, .7, 'ShaderNodeTexNoise')):
        t = nt.nodes.new(kind); t.inputs['Scale'].default_value = S; bp = nt.nodes.new('ShaderNodeBump'); bp.inputs['Strength'].default_value = st; bp.inputs['Distance'].default_value = dist
        nt.links.new(tc.outputs['Object'], t.inputs['Vector']); nt.links.new(t.outputs[0], bp.inputs['Height'])
        if prev: nt.links.new(prev.outputs[0], bp.inputs['Normal'])
        prev = bp
    nt.links.new(prev.outputs[0], b.inputs['Normal'])
skinbump(M_PAW, 46, .02)
M_NOSE = principled('nose', None, Roughness=.28, Coat_Weight=1., Coat_Roughness=.07, **SSS)
skinbump(M_NOSE, 60, .006)
M_EYE = principled('eye', None, Roughness=.12, Specular_IOR_Level=0.)
M_TOOTH = principled('tooth', (.93, .88, .76), Roughness=.2, Coat_Weight=.6, **SSS)
M_CLAW = principled('claw', None, Roughness=.35, Coat_Weight=.3)
M_MOUTH = principled('mouth', None, Roughness=.4)
M_LINE = principled('line', (.02, .009, .006), Roughness=.4)
M_GOLD = principled('goldtooth', (1, .6, .13), Metallic=.45, Roughness=.2, Emission_Color=(1, .5, .06, 1), Emission_Strength=.22)
M_GLINT = principled('glint', (0, 0, 0), Emission_Color=(1, .95, .87, 1), Emission_Strength=2.6)
def hairmat(rough, coat):
    m = bpy.data.materials.new('fur'); m.use_nodes = True; nt = m.node_tree; nt.nodes.clear()
    h = nt.nodes.new('ShaderNodeBsdfHairPrincipled'); o = nt.nodes.new('ShaderNodeOutputMaterial'); at = nt.nodes.new('ShaderNodeAttribute')
    at.attribute_name = 'Col'; h.parametrization = 'COLOR'
    nt.links.new(at.outputs['Color'], h.inputs['Color']); nt.links.new(h.outputs[0], o.inputs[0])
    h.inputs['Roughness'].default_value = rough; h.inputs['Radial Roughness'].default_value = .45
    h.inputs['IOR'].default_value = 1.45 if GOLD else 1.36
    if 'Coat' in h.inputs: h.inputs['Coat'].default_value = coat
    return m
M_FUR = hairmat(.24 if GOLD else .34, .3 if GOLD else 0)

# ── 이어진 몸 하나 ──
PZ = .26        # 앞발을 들어 올린 높이
NOSE = A([0, 0, .765]); EX, EZ = .272, .985
def body_rest():
    nu, nv = 150, 130
    t = np.linspace(0, 1, nv); lo = t < .35
    z = np.where(lo, -.92 + t / .35 * 1.04, 0); r = np.where(lo, .665 + .09 * sm(0, .3, t), 0)
    ph = np.clip((t - .35) / .65, 0, 1) * (np.pi / 2 - .004)
    z = np.where(lo, z, .12 + 1.29 * np.sin(ph)); r = np.where(lo, r, .755 * np.cos(ph) ** .84)
    an = np.linspace(0, 2 * np.pi, nu, endpoint=False)
    x = r[:, None] * np.cos(an); y = r[:, None] * np.sin(an) * .82; z = np.repeat(z[:, None], nu, 1)
    fr = sm(.1, -.3, y)
    y = y - fr * (.27 * g2(x, .27, z - .69, .2))                       # 주둥이
    ck = sum(g2(x - s * .43, .2, z - .64, .2) for s in (-1, 1)) * fr    # 볼살
    x = x * (1 + .13 * ck); y = y - .07 * ck
    y = y + fr * .045 * sum(g2(x - s * EX, .13, z - EZ, .13) for s in (-1, 1))   # 눈두덩
    b = (np.stack([x, y, z], -1).reshape(-1, 3), grid_faces(nu, nv, True))
    cap = ell((0, 0, -.88), (.66, .54, .06))
    arms = []
    for s in (-1, 1):
        for k in np.linspace(0, 1, 9):
            c = (1 - k) * A([s * .56, -.24, .36]) + k * A([s * .585, -.76, .06 + PZ]); q = .205 - .055 * k
            arms.append(ell(c, (q, q, q), 24, 14))
    return remesh(*join([b, cap] + arms), .026, 7)
BV, BF = body_rest()
bvh = BVHTree.FromPolygons(BV.tolist(), [list(dict.fromkeys(f)) for f in BF.tolist()])
def surf(x, z):
    h = bvh.ray_cast(Vector((x, -3, z)), Vector((0, 1, 0))); return (h[0].y, A(h[1])) if h[0] else (-.5, A([0, -1., 0]))
NOSE[1] = surf(0, .765)[0] - .035
EYES = []
for s in (-1, 1):
    y, n = surf(s * EX, EZ); n = A([n[0] * .75, min(n[1], -.3), n[2] * .35]); n /= np.linalg.norm(n); EYES.append((s, A([s * EX, y, EZ]) - n * .02, n))

def paw_rest(s):
    P = [ell((s * .6, -.84, .05), (.185, .12, .135))]; C = []
    for i, an in enumerate(np.radians([-58, -29, 0, 29, 58])):
        d = A([math.sin(an), -.42, -math.cos(an) * .8]); d /= np.linalg.norm(d); L = [.15, .185, .2, .185, .15][i]
        o = A([s * .6 + math.sin(an) * .1, -.875, .02 - math.cos(an) * .035])
        for k in np.linspace(0, 1, 6): P.append(ell(o + d * L * k, [.05 + .008 * math.sin(k * 3)] * 3, 18, 12))
        C.append(ell(o + d * (L + .055), (.034, .026, .068), 18, 12, 1, towards(d)))
    return remesh(*join(P), .015, 5), join(C)
PAWS = [paw_rest(s) for s in (-1, 1)]

# ── 색 ──
SOIL = A([.105, .055, .028])
def noise(p, f): 
    q = p * f; w = np.sin(q @ A([[1.7, .9, .4], [-.6, 1.5, .8], [.5, -.7, 1.9]]).T + 1.3 * np.sin(q[:, [1, 2, 0]] * 1.31 + 2))
    return (w.sum(1) + np.sin(q @ A([4.1, 3.3, 5.2]) + w[:, 0] * 2) * .8) / 3.8
if GOLD: C_FUR, C_LITE, C_BLUSH, C_DARK = A([.97, .255, .012]), A([.98, .56, .16]), A([.98, .3, .1]), A([.6, .24, .02])
else:    C_FUR, C_LITE, C_BLUSH, C_DARK = A([.135, .050, .020]), A([.90, .46, .18]), A([.93, .30, .22]), A([.05, .024, .017])
C_LID = A([.74, .33, .035]) if GOLD else C_FUR * .95
def furcol(p):
    x, y, z = p.T; fr = sm(-.12, -.35, y)
    d = np.minimum(np.hypot(x / .36, (z - .64) / .235), np.hypot(x / .43, (z + .1) / .5))
    c = mix(np.repeat(C_FUR[None], len(p), 0), np.repeat(C_LITE[None], len(p), 0), sm(1.1, .84, d) * fr)
    for s in (-1, 1): c = mix(c, C_BLUSH[None], (.6 if GOLD else .38) * g2(x - s * .46, .125, z - .705, .095) * fr)
    return mix(c, C_FUR[None] * .72, .5 * sm(.35, -.25, z) * sm(.35, .55, np.abs(x)))

# ── 털: 뿌리 표본은 한 번만 뽑아 프레임 사이에 깜빡이지 않는다 ──
def fur_rest(n):
    T = np.concatenate([BF[:, [0, 1, 2]], BF[:, [0, 2, 3]]]); p, q, r = (BV[T[:, i]] for i in range(3))
    N = np.cross(q - p, r - p); ar = np.linalg.norm(N, axis=1); ok = (ar > 1e-9) & (p[:, 1] < .32) & (p[:, 2] > -.72)
    T, p, q, r, N, ar = T[ok], p[ok], q[ok], r[ok], N[ok], ar[ok]
    vn = np.zeros_like(BV); [np.add.at(vn, T[:, i], N) for i in range(3)]; vn /= np.linalg.norm(vn, axis=1)[:, None] + 1e-9
    i = rng.choice(len(T), n, p=ar / ar.sum()); u, v = rng.random((2, n)); fl = u + v > 1; u[fl], v[fl] = 1 - u[fl], 1 - v[fl]
    w = np.stack([1 - u - v, u, v], 1)[:, :, None]
    R = (np.stack([p[i], q[i], r[i]], 1) * w).sum(1); Nn = (vn[T[i]] * w).sum(1); Nn /= np.linalg.norm(Nn, axis=1)[:, None]
    flow = np.repeat(A([[0, -.1, -1.]]), n, 0)
    m = g2(R[:, 0], .4, R[:, 2] - .72, .3) * (R[:, 1] < -.2)          # 주둥이 털은 코에서 바깥으로
    out = R - NOSE; out /= np.linalg.norm(out, axis=1)[:, None]; flow = mix(flow, out, m)
    flow -= Nn * (flow * Nn).sum(1)[:, None]; flow /= np.linalg.norm(flow, axis=1)[:, None] + 1e-6
    clump = np.sin(R @ A([[31, 17, 5], [9, 29, 23], [13, 7, 37]]).T + 2 * np.sin(R @ A([[11, 5, 7], [3, 13, 9], [8, 6, 15]]).T))
    d = Nn * .62 + flow * .72 + clump * .13 + rng.normal(0, .15, (n, 3)); d /= np.linalg.norm(d, axis=1)[:, None]
    L = .088 * rng.uniform(.65, 1.2, n) * (1 - .45 * m)
    tuft = np.exp(-(np.hypot(R[:, 0] - .05, R[:, 1] + .08) / .1) ** 2) * (R[:, 2] > 1.2) * rng.uniform(.2, 1, n); L = L * (1 + 1.7 * tuft)
    d = d + tuft[:, None] * A([.75, -.2, .8]); d /= np.linalg.norm(d, axis=1)[:, None]
    col = furcol(R) * np.exp(rng.normal(0, .16, n))[:, None]
    gi = rng.choice(n, n // 42, replace=False); kd = KDTree(len(gi)); [kd.insert(R[j], m_) for m_, j in enumerate(gi)]; kd.balance()
    gd = gi[A([kd.find(x)[1] for x in R])]
    pull = (R[gd] + d[gd] * L[gd][:, None] * 1.1 - R - d * L[:, None]) * (.62 * rng.uniform(.5, 1, n))[:, None]
    k = np.linspace(0, 1, 4)[None, :, None]
    P = R[:, None] + d[:, None] * L[:, None, None] * k + (flow * .35 - Nn * .16)[:, None] * L[:, None, None] * k ** 2 + pull[:, None] * k ** 1.5
    dirt = sm(.45, .75, noise(R, 5.5)) * sm(.45, .1, R[:, 2]) * .75 + .8 * g2(R[:, 0] + .2, .1, R[:, 2] - 1.24, .06) * (R[:, 1] < 0)
    return R, P, np.clip(mix(col, np.repeat(SOIL[None], n, 0), np.clip(dirt, 0, 1)), 0, .97)
FR_, FP, FC = fur_rest(110000 if PX > 300 else 80000)
def whiskers():
    W = []
    for s in (-1, 1):
        for i, (dz, up) in enumerate([(.05, .13), (0, .02), (-.05, -.1)]):
            x0 = s * (.19 + .02 * (i == 1)); y0 = surf(x0, .7 + dz)[0]; t = np.linspace(0, 1, 8)[:, None]; ln = {(-1, 0): 1.1, (-1, 2): .7, (1, 1): 1.15, (1, 0): .8}.get((s, i), 1); up = up + .05 * (s > 0)
            W.append(A([x0, y0, .7 + dz]) + t * A([s * .42, -.1, up]) * ln + t ** 2 * A([s * .05, .1, -.07]))
    return np.stack(W)
WH = whiskers()

def curves(name, P, C, r0, mat):
    n, k = P.shape[:2]; cu = bpy.data.hair_curves.new(name); cu.add_curves([k] * n)
    cu.attributes['position'].data.foreach_set('vector', (P + ORG).astype('f').ravel())
    ra = cu.attributes.get('radius') or cu.attributes.new('radius', 'FLOAT', 'POINT')
    ra.data.foreach_set('value', np.tile(r0 * (1 - .82 * np.linspace(0, 1, k) ** 1.5), n).astype('f'))
    c = cu.attributes.new('Col', 'FLOAT_COLOR', 'CURVE'); c.data.foreach_set('color', np.c_[C, np.ones(n)].astype('f').ravel())
    cu.materials.append(mat); o = bpy.data.objects.new(name, cu); scene.collection.objects.link(o); FRAME.append(o)

# ── 포즈 ──
LIDS = [(.42, .16)] * 5 + [(-.3, -.34), (.0, -.08), (.42, .2), (.5, .08), (.55, .02), (.5, .06), (.44, .12)]   # (왼눈, 오른눈) 눈꺼풀 높이, 화면 기준
def pose(i):
    d = dict(br=0, yaw=0, tilt=0, sq=1., puff=0, tw=(0, 0), eye=1., lid='open', lids=(2, 2), mouth=.8, mw=1., spin=0, look=0, brow=(0, 0), hair=1.)
    if i < 12:
        p = 2 * math.pi * i / 12; sly = math.sin(p)
        d.update(br=sly, yaw=.25 * sly, look=sly, tilt=-.045 + .035 * math.cos(p), lids=LIDS[i], brow=(.0, .04 + .018 * (1 - math.cos(p + .6))),
                 tw=(.010 * math.sin(3 * p), .014 * math.sin(4 * p)), mouth=.8 + .12 * math.sin(p))
    elif i == 12: d.update(sq=.77, eye=1.2, lid='shock', mouth=1.5, mw=.62, brow=(.075, .095), hair=1.55, tilt=.04)
    else:
        k = i - 13; d.update(sq=[1.03, .96, 1.][k], tilt=[-.17, .02, .16][k], yaw=[.14, 0, -.12][k], puff=1., lid='dizzy', lids=(-.12, 2),
                             spin=k * 2.1, mouth=.62, mw=.72, brow=(-.035, .05), hair=1.12)
    return d
def deform(p, q):
    s = p.shape; p = p.reshape(-1, 3).copy(); x, y, z = p.T
    fr = sm(0, -.3, y)
    w = g2(x - NOSE[0], .2, z - NOSE[2], .15) * fr; x = x + w * q['tw'][0]; z = z + w * q['tw'][1]
    if q['puff']:
        for e in (-1, 1):
            c = q['puff'] * g2(x - e * .43, .2, z - .64, .18) * fr; x = x + e * .1 * c; y = y - .09 * c
    up = sm(-.05, .55, z); b = 1 + .02 * q['br'] * up; wd = 1 + (1 / q['sq'] ** .55 - 1) * up
    x, y = x * b * wd, y * b * wd; zz = np.maximum(z, 0); z = z + zz * ((1 + .014 * q['br']) * q['sq'] - 1)
    t = q['yaw'] * sm(.12, .8, z); x, y = x * np.cos(t) - y * np.sin(t), x * np.sin(t) + y * np.cos(t)
    t = q['tilt'] * sm(0, .7, z); z0 = .1; x, z = x * np.cos(t) + (z - z0) * np.sin(t), z0 + (z - z0) * np.cos(t) - x * np.sin(t)
    return np.stack([x, y, z], 1).reshape(s)

def build(i):
    for o in FRAME:
        d = o.data; bpy.data.objects.remove(o)
        (bpy.data.meshes if isinstance(d, bpy.types.Mesh) else bpy.data.hair_curves).remove(d)
    FRAME.clear(); q = pose(i); D = lambda g: (deform(g[0], q), g[1]); lid = q['lid']
    # 입 모양: 위 곡선과 아래 곡선
    W = .155 * q['mw']; Zm = .565 if lid != 'shock' else .555; hgt = .125 * q['mouth']; smile, sk = (.03, .042) if i < 12 else (0, 0) if lid == 'shock' else (-.02, -.02)
    top = lambda u: Zm + smile * u ** 2 + sk * u + (.04 * np.sqrt(np.clip(1 - u * u, 0, 1)) if lid == 'shock' else 0)
    bot = lambda u: Zm + smile * u ** 2 + sk * u - hgt * (1 + 9 * sk * u) * np.sqrt(np.clip(1 - u * u, 0, 1))
    def inmouth(p, g):
        u = p[:, 0] / (W * g); m = np.abs(u) < 1; u = np.clip(u, -1, 1); e = (g - 1) * .1
        return m & (p[:, 2] < top(u) + e) & (p[:, 2] > bot(u) - e) & (p[:, 1] < -.2)
    f = BF[~inmouth(BV, .97)[BF].any(1)]
    make_mesh('body', deform(BV, q), f, M_SKIN, furcol(BV) * (A([.5, .9, .8]) if GOLD else .55))
    # 입속
    U, Vv = np.meshgrid(np.sin(np.linspace(-np.pi / 2, np.pi / 2, 31)), np.linspace(0, 1, 15)); U = U.ravel(); Vv = Vv.ravel()
    z = top(U) * (1 - Vv) + bot(U) * Vv; x = U * W; y = A([surf(a_, b_)[0] for a_, b_ in zip(x, z)])
    dep = .15 * np.sqrt(np.clip((1 - U ** 2) * 4 * Vv * (1 - Vv), 0, 1))
    ton = sm(.62, .8, Vv + .12 * U ** 2 * -1); 
    make_mesh('mouth', deform(np.stack([x, y - .004 + dep * (1 - .55 * ton), z], 1), q), grid_faces(31, 15, False), M_MOUTH,
              mix(np.repeat(A([[.16, .02, .018]]), len(U), 0), A([[.85, .25, .24]]), ton))
    rim = lambda fn: [(u * W, surf(u * W, fn(u))[0] - .006, fn(u)) for u in np.sin(np.linspace(-np.pi / 2, np.pi / 2, 31))]
    make_mesh('lip', *D(join([tube(rim(top), .009), tube(rim(bot), .008)])), M_LINE)
    # 앞니 두 개
    tz = float(top(0)); ty = surf(0, tz)[0]; th = .046 if lid != 'dizzy' else .036
    for s, w, l, tl in ((-1, .036, 1.12, .05), (1, .032, .86, -.13)):        # 짝이 안 맞는 앞니. 황금은 하나가 금니
        v, f = ell((0, 0, 0), (w, .022, th * l), 28, 20, .55); v = v @ A([[math.cos(tl), 0, math.sin(tl)], [0, 1, 0], [-math.sin(tl), 0, math.cos(tl)]])
        make_mesh('tooth', *D((v + A([s * .036, ty - .006, tz - th * l + .01]), f)), M_GOLD if GOLD and s > 0 else M_TOOTH)
    if lid == 'dizzy':
        x = -.05; tz = float(bot(x / W)); make_mesh('tongue', *D(ell((x, surf(x, tz)[0] - .025, tz - .03), (.045, .03, .075), 28, 20)), M_PAW, A([.86, .24, .24]))
    # 코: 위가 넓은 둥근 세모
    nv, nf = ell((0, 0, 0), (.158, .115, .112), 56, 36, .92); nv[:, 0] *= 1 + 1.6 * nv[:, 2]; nv[:, 2] += .012 * np.abs(nv[:, 0]) / .15
    ncol = mix(np.repeat(A([[.90, .20, .22]]), len(nv), 0), A([[.98, .38, .34]]), sm(-.02, .1, nv[:, 2]))
    for s in (-1, 1): 
        w = g2(nv[:, 0] - s * .055, .03, nv[:, 2] + .045, .02) * (nv[:, 1] < 0); nv[:, 1] += .03 * w; ncol = mix(ncol, A([[.2, .025, .035]]), np.clip(w * 1.3, 0, 1))
    nd = np.clip(sm(.05, .5, noise(nv + 3, 26)) * sm(-.02, .09, nv[:, 2] - .5 * nv[:, 0]) + 1.2 * g2(nv[:, 0] + .09, .045, nv[:, 2] - .04, .035), 0, 1) * .85
    make_mesh('nose', *D((nv + NOSE, nf)), M_NOSE, mix(ncol, SOIL[None], nd), nd)
    # 눈
    cull = []; LH = []
    for s, c, n in EYES:
        R = towards(n); R = np.stack([np.cross([0, 0, 1.], n), n, np.zeros(3)], 1); R[:, 0] /= np.linalg.norm(R[:, 0]); R[:, 2] = np.cross(n, R[:, 0])
        if R[2, 2] < 0: R[:, 2] *= -1
        loc = lambda p: p @ R.T + c                       # 눈 좌표: x 가로, y 앞, z 위
        onb = lambda x, z, e: A([[X, surf(X, Z)[0] - e, Z] for X, Z in zip(c[0] + x, c[2] + z)])
        L = q['lids'][0 if s < 0 else 1]
        if lid != 'dizzy' or L < 1:
            sx, sz, sy = .166 * (1.06 if lid == 'shock' else 1), .192 * q['eye'], .085; cull.append((c[0], c[2], sx * 1.0, sz * 1.0))
            v, f = ell((0, 0, 0), (sx, sz, sy), 48, 40); v = v[:, [0, 2, 1]]; f = f[:, ::-1]; v = np.c_[v[:, 0], v[:, 1], v[:, 2]]
            e = np.hypot(v[:, 0] / sx - .1 * q['look'], v[:, 2] / sz + .06)
            iris = sm(.86, .7, e) * sm(.4, .56, e) * sm(.35, -.75, v[:, 2] / sz)
            col = mix(np.repeat(A([[.006, .004, .004]]), len(v), 0), A([[.16, .06, .022]]), iris)
            make_mesh('eye', *D((loc(v), f)), M_EYE, col)
            ax = np.sign(R[0, 0]); gx, gz = (-.03 + .02 * q['look']) * ax, min(.06, L * sz - .046)      # 창문처럼 살짝 누운 빛 하나, 두 눈 같은 쪽
            if L > .0:
                nn = A([gx / sx ** 2, sy * math.sqrt(1 - (gx / sx) ** 2 - (gz / sz) ** 2) / sy ** 2, gz / sz ** 2]); py = nn[1] * sy ** 2; nn /= np.linalg.norm(nn)
                g, gf = ell((0, 0, 0), (.036 if s < 0 else .034, .031, .006), 24, 12, .8)
                make_mesh('glint', *D((loc(g @ towards(nn).T + A([gx, py, gz]) + nn * .003), gf)), M_GLINT)
            if L < 1:        # 눈꺼풀: 눈보다 조금 큰 껍질을 아래로 끌어내린다
                U_, V_ = np.meshgrid(np.linspace(-1, 1, 41) * np.pi / 2, np.linspace(0, 1, 16)); U_, V_ = U_.ravel(), V_.ravel()
                sl = -.10 * s * ax; X = np.sin(U_); zl = L + sl * X - .16 * (1 - X ** 2) * (L < 0); lim = np.cos(U_)
                Z = np.clip(zl, -lim, lim) * (1 - V_) + lim * V_
                pt = lambda X, Z, e: loc(np.stack([X * sx * e, sy * e * np.sqrt(np.clip(1 - X ** 2 - Z ** 2, 0, 1)), Z * sz * e], 1))
                make_mesh('lid', *D((pt(X, Z, 1.09), grid_faces(41, 16, False))), M_SKIN, C_LID)
                e0 = slice(2, 39); make_mesh('lash', *D(tube(pt(X[:41][e0], Z[:41][e0], 1.10), .0105 if L > -.2 else .017)), M_LINE)
                pr = np.random.default_rng(3 + s); h = 5000; ux = pr.uniform(-.98, .98, h); lm = np.sqrt(1 - ux ** 2); zb = np.clip(L + sl * ux - .16 * (1 - ux ** 2) * (L < 0), -lm, lm)
                uz = zb + (lm - zb) * pr.random(h); r0 = pt(ux, uz, 1.09); o3 = pt(ux, uz, 1.3) - r0; o3 /= np.linalg.norm(o3, axis=1)[:, None]
                hd = (o3 * .55 + A([s * .25, -.1, -.6]) + pr.normal(0, .16, (h, 3))) * .046 * np.clip((uz - zb) * 3 + .35, 0, 1)[:, None]
                LH.append((r0[:, None] + hd[:, None] * np.linspace(0, 1, 4)[None, :, None], C_FUR * np.exp(pr.normal(0, .15, h))[:, None]))
        else:
            cull.append((c[0], c[2], .16, .165)); v, f = ell((0, 0, 0), (.166, .172, .06), 40, 30); v = v[:, [0, 2, 1]]
            make_mesh('eyeW', *D((loc(v), f)), M_EYE, A([.9, .84, .74]))
            t = np.linspace(.03, 1, 90); an = -s * t * 2.3 * 2 * np.pi + q['spin']; r = .142 * t
            X, Z = r * np.cos(an), r * np.sin(an); Y = .06 * np.sqrt(np.clip(1 - (X / .166) ** 2 - (Z / .172) ** 2, 0, 1)) + .004
            make_mesh('spiral', *D(tube(loc(np.stack([X, Y, Z], 1)), .015)), M_LINE)
        # 눈썹
        t = np.linspace(-1, 1, 16); up = q['brow'][0 if s < 0 else 1]; ang = {'dizzy': -.045, 'shock': -.02}.get(lid, .03 if s < 0 else -.014)
        tv = np.random.default_rng(5 + s); h = 420; tt = tv.uniform(-1, 1, h); th_ = tv.uniform(-1, 1, h) * .02 * np.sqrt(1.05 - tt ** 2)      # 눈썹도 털이다
        rb = onb(s * .015 + tt * .082, .25 + up - s * tt * ang - .024 * tt ** 2 + th_, .03)
        db = A([s * .045, -.035, .012]) * tv.uniform(.7, 1.3, h)[:, None] + tv.normal(0, .008, (h, 3))
        LH.append((rb[:, None] + db[:, None] * np.linspace(0, 1, 4)[None, :, None], np.repeat(C_DARK[None], h, 0)))
    # 털
    keep = ~inmouth(FR_, 1.14); front = FR_[:, 1] < -.1
    for cx, cz, rx, rz in cull: keep &= ~(front & (np.hypot((FR_[:, 0] - cx) / rx, (FR_[:, 2] - cz) / rz) < 1))
    keep &= ~(front & (np.hypot(FR_[:, 0] / .13, (FR_[:, 2] - NOSE[2]) / .09) < 1))
    for (pv, _), _ in PAWS: keep &= ~((FR_[:, 1] < -.7) & (np.hypot((FR_[:, 0] - np.sign(pv[0, 0]) * .6) / .24, (FR_[:, 2] + .03 - PZ) / .17) < 1))
    fp = FR_[:, None] + (FP - FR_[:, None]) * (1 + (q['hair'] - 1) * sm(.56, .85, np.hypot(FR_[:, 0] / .95, FR_[:, 2] - .82) + (FR_[:, 1] > 0)))[:, None, None]
    curves('fur', deform(fp[keep], q), FC[keep], .0042, M_FUR)
    curves('fine', deform(np.concatenate([p for p, _ in LH]), q), np.concatenate([c for _, c in LH]), .0042, M_FUR)
    curves('whisk', deform(WH, q), np.repeat(A([[.93, .86, .75]]), len(WH), 0), .0052, M_FUR)
    # 앞발
    for (pv, pf), claw in PAWS:
        s = np.sign(pv[0, 0]); c = A([s * .6, -.84, .05]); t = {1: -.2, -1: .07}[s]; Rz = A([[math.cos(t), 0, math.sin(t)], [0, 1, 0], [-math.sin(t), 0, math.cos(t)]])
        off = c + A([0, 0, PZ + .012 * q['br'] + (.03 if s > 0 else -.01)]) + A([s * .06, 0, .09]) * (i == 12)
        d = np.clip(sm(-.02, -.27, pv[:, 2] + .13 * noise(pv, 13)) * .9 + sm(.1, .55, noise(pv, 9)) * .7, 0, .95)
        kn = pv - c; d = np.clip(d + .5 * np.clip(-np.cos(np.arctan2(kn[:, 0], -kn[:, 2] - .02) * 6.2), 0, 1) ** 6 * sm(-.02, -.12, kn[:, 2]), 0, .95)   # 손가락 사이에 낀 흙
        base_c = mix(np.repeat(A([[.88, .34, .27]]), len(pv), 0), A([[.93, .24, .2]]), sm(-.05, -.22, pv[:, 2]))
        make_mesh('paw', (pv - c) @ Rz.T + off, pf, M_PAW, mix(base_c, SOIL[None], d), d)
        cv = claw[0]; d = np.clip(sm(.1, .5, noise(cv, 21)) * .8 + .2, 0, 1)
        w = (cv - c) @ Rz.T + off + ORG; print('CLAW line', i, round(float((w[:, 2] / w[:, 1]).min() * ORG[1] - ORG[2]), 3))
        make_mesh('claw', (cv - c) @ Rz.T + off, claw[1], M_CLAW, mix(np.repeat(A([[.80, .68, .50]]), len(cv), 0), SOIL[None], d), d)
os.makedirs(OUT, exist_ok=True)
for i in FR:
    t = time.time(); build(i); scene.render.filepath = f'{OUT}/{KIND}_{i:02d}.png'; bpy.ops.render.render(write_still=True); print('FRAME', KIND, i, round(time.time() - t, 1), flush=True)
