"""배경: 해질녘 언덕 풀밭.  blender -b --factory-startup -P env.py -- build | preview | tile i n | mask | (합치기) stitch n | over
over: 게임 여백까지 풀밭이 이어지게 16:9 바깥(양옆 OX, 아래 OY)만 더 구워 out/env/back.png 둘레에 붙인다(가운데 그림은 그대로)"""
import sys, os, math
B = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, B)
import bpy, numpy as np
from mathutils import Vector, noise
import base
from base import HOLES, SLOPE, F, ASPECT, unproject, ground_z
W = B + '/wip/env/'; OUT = B + '/out/env/'; BLEND = W + 'env.blend'
rng = np.random.default_rng(11)
CS, SN = math.cos(SLOPE), math.sin(SLOPE)
HP = np.array([tuple(h) for h in HOLES])
OX, OY = .1, .15                              # 16:9 그림 밖으로 더 굽는 비율(왼쪽·오른쪽 각각, 아래). pack_mole.py OVER와 같게
DROP = .18                                    # 풀밭은 구멍 평면보다 조금 낮다 = 둔덕 높이

# ---------- 도우미 ----------
def nz(p, s=1, o=4, off=0):
    return np.array([noise.fractal((x*s+off, y*s-off, z*s+off*.7), .9, 2.1, o) for x, y, z in p])
def sm(a, b, x):
    t = np.clip((x-a)/(b-a), 0, 1); return t*t*(3-2*t)
def mesh(name, v, f, mat=None, attrs={}, smooth=True):
    m = bpy.data.meshes.new(name); m.from_pydata(np.asarray(v, float).tolist(), [], [list(map(int, q)) for q in f])
    for k, a in attrs.items():
        m.attributes.new(k, 'FLOAT', 'POINT').data.foreach_set('value', np.asarray(a, np.float32))
    if mat: m.materials.append(mat)
    m.polygons.foreach_set('use_smooth', [smooth]*len(m.polygons)); m.update(); return m
def obj(name, m, col=None):
    o = bpy.data.objects.new(name, m); (col or bpy.context.scene.collection).objects.link(o); return o
class NT:                                     # 짧은 노드 작성기
    def __init__(s, name):
        s.m = bpy.data.materials.new(name); s.m.use_nodes = True; s.t = s.m.node_tree; s.t.nodes.clear()
    def n(s, typ, ins={}, **kw):
        q = s.t.nodes.new(typ)
        for k, v in kw.items(): setattr(q, k, v)
        for k, v in ins.items():
            if isinstance(v, bpy.types.NodeSocket): s.t.links.new(v, q.inputs[k])
            else: q.inputs[k].default_value = v
        return q
    def math(s, op, a, b=0, clamp=False): return s.n('ShaderNodeMath', {0: a, 1: b}, operation=op, use_clamp=clamp).outputs[0]
    def mix(s, f, a, b, mode='MIX'): return s.n('ShaderNodeMixRGB', {0: f, 1: a, 2: b}, blend_type=mode).outputs[0]
    def attr(s, name, inst=False): return s.n('ShaderNodeAttribute', attribute_name=name, attribute_type='INSTANCER' if inst else 'GEOMETRY').outputs['Fac']
    def noise(s, scale, detail=3, vec=None):
        vec = vec or s.n('ShaderNodeNewGeometry').outputs['Position']
        return s.n('ShaderNodeTexNoise', {'Vector': vec, 'Scale': scale, 'Detail': detail}).outputs[0]
    def rng(s, x, a, b): return s.n('ShaderNodeMapRange', {0: x, 1: a, 2: b}, interpolation_type='SMOOTHSTEP').outputs[0]
    def out(s, sh, haze=0, hc=(1, .7, .5)):
        if haze: sh = s.n('ShaderNodeMixShader', {0: haze, 1: sh, 2: s.n('ShaderNodeEmission', {0: (*hc, 1)}).outputs[0]}).outputs[0]
        s.n('ShaderNodeOutputMaterial', {0: sh}); return s.m
def c(*a): return (*a, 1)

def leafmat(name, col, tr=.5, haze=0, rough=.5, trans=None, hc=(1, .7, .5)):
    """col: NT → 색 소켓. 앞면 반사 + 역광 투과"""
    k = NT(name); cc = col(k)
    p = k.n('ShaderNodeBsdfPrincipled', {'Base Color': cc, 'Roughness': rough, 'Specular IOR Level': .35})
    t = k.n('ShaderNodeBsdfTranslucent', {0: k.mix(1, cc, c(*(trans or (1.5, 1.35, .6))), 'MULTIPLY')})
    return k.out(k.n('ShaderNodeMixShader', {0: tr, 1: p.outputs[0], 2: t.outputs[0]}).outputs[0], haze, hc)

def grass_col(k):
    r, h = k.attr('rnd'), k.attr('h')
    patch = k.rng(k.noise(.35, 3), .40, .62)
    a = k.mix(patch, c(.026, .085, .022), c(.10, .165, .032))
    a = k.mix(k.math('MULTIPLY', k.rng(r, .2, .9), .75), a, c(.17, .23, .045))
    a = k.mix(k.rng(r, .93, .96), a, c(.42, .30, .11))             # 마른 잎
    a = k.mix(k.math('MULTIPLY', k.rng(h, .5, 1), .5), a, c(.40, .36, .12))
    return k.mix(k.rng(h, 0, .5), k.mix(1, a, c(.3, .32, .25), 'MULTIPLY'), a)

def instancer(name, P, rot, scl, idx, col):
    n = len(P); m = bpy.data.meshes.new(name); m.vertices.add(n); m.vertices.foreach_set('co', np.asarray(P, np.float32).ravel())
    for k, a in (('rot', rot), ('scl', scl)):
        m.attributes.new(k, 'FLOAT_VECTOR', 'POINT').data.foreach_set('vector', np.asarray(a, np.float32).ravel())
    m.attributes.new('idx', 'INT', 'POINT').data.foreach_set('value', np.asarray(idx, np.int32))
    o = obj(name, m); g = bpy.data.node_groups.new(name, 'GeometryNodeTree')
    g.interface.new_socket('Geometry', in_out='INPUT', socket_type='NodeSocketGeometry'); g.interface.new_socket('Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')
    N, L = g.nodes.new, g.links.new
    def at(nm, t):
        q = N('GeometryNodeInputNamedAttribute'); q.data_type = t; q.inputs['Name'].default_value = nm
        return next(s for s in q.outputs if s.enabled and s.name == 'Attribute')
    gi, go, ip, ci, er = N('NodeGroupInput'), N('NodeGroupOutput'), N('GeometryNodeInstanceOnPoints'), N('GeometryNodeCollectionInfo'), N('FunctionNodeEulerToRotation')
    ci.inputs['Collection'].default_value = col; ci.inputs['Separate Children'].default_value = True; ci.inputs['Reset Children'].default_value = True
    L(gi.outputs[0], ip.inputs['Points']); L(ci.outputs[0], ip.inputs['Instance']); ip.inputs['Pick Instance'].default_value = True
    L(at('idx', 'INT'), ip.inputs['Instance Index']); L(at('rot', 'FLOAT_VECTOR'), er.inputs[0]); L(er.outputs[0], ip.inputs['Rotation'])
    L(at('scl', 'FLOAT_VECTOR'), ip.inputs['Scale']); L(ip.outputs[0], go.inputs[0])
    o.modifiers.new('GN', 'NODES').node_group = g; return o
def coll(name, meshes):
    q = bpy.data.collections.new(name)
    for i, m in enumerate(meshes): obj(f'{name}_{i:03d}', m, q)
    return q

# ---------- 땅 ----------
def local(x, y):
    """풀밭 평면 위 월드 (x,y) → 가장 가까운 구멍 좌표 (lx, ly, r, 번호)"""
    lx = x[:, None]-HP[None, :, 0]; ly = (y[:, None]-HP[None, :, 1])/CS
    r = np.hypot(lx, ly); i = r.argmin(1); k = np.arange(len(x)); return lx[k, i], ly[k, i], r[k, i], i
def bez(a, b, c, n=60):
    t = np.linspace(0, 1, n)[:, None]; return (1-t)**2*np.array(a)+2*t*(1-t)*np.array(b)+t*t*np.array(c)
PATHS = np.vstack([bez(HP[3, :2], (HP[3, 0]+1.6, 29.6), HP[1, :2]), bez(HP[1, :2], (1.9, 31), HP[5, :2]), bez(HP[1, :2], (2.0, 34.6), (2.6, 38.5)),
                   bez(HP[4, :2], (-1.2, 23.6), (-2.3, 21)), bez(HP[2, :2], (HP[2, 0]+2.6, 32), (9.5, 30.6)), bez(HP[0, :2], (-6.5, 31.6), (-9.5, 32.4))])
def trod(x, y):
    """밟힌 길 0..1"""
    p = np.c_[x, y, 0*x]; d = np.sqrt(((p[:, None, :2]-PATHS[None])**2).sum(2).min(1))
    return 1-sm(.16, .52, d+.22*nz(p, 1.1, 3, 5))
def terrain(x, y):
    """풀밭 높이"""
    _, _, r, _ = local(x, y)
    p = np.c_[x, y, np.zeros_like(x)]; free = sm(2.0, 3.6, r)
    z = HP[3, 2]+(y-HP[3, 1])*math.tan(SLOPE)-DROP+free*(.22*nz(p, .42, 3, 3)+.05)-.05*trod(x, y)
    ridge = 36.5+.8*np.sin(x*.33+1)+.4*np.sin(x*.71)
    return z-.09*np.clip(y-ridge, 0, None)**2-np.clip(y-ridge, 0, None)*.25

def build_ground():
    k = NT('Dirt'); d = k.attr('deep'); w = k.attr('wet'); n1 = k.noise(5, 6); n2 = k.noise(38, 4)
    a = k.mix(k.rng(n1, .35, .65), c(.085, .043, .021), c(.21, .115, .056))
    a = k.mix(k.math('MULTIPLY', k.rng(n2, .55, .72), .6), a, c(.34, .21, .11))
    a = k.mix(w, a, k.mix(1, a, c(.42, .40, .42), 'MULTIPLY')); a = k.mix(d, a, c(.0007, .0004, .0003))
    b = k.n('ShaderNodeBump', {'Strength': .7, 'Distance': .03, 'Height': k.noise(26, 8)})
    p = k.n('ShaderNodeBsdfPrincipled', {'Base Color': a, 'Roughness': .95, 'Specular IOR Level': k.math('MULTIPLY', k.math('SUBTRACT', 1, d), .15), 'Normal': b.outputs[0]})
    dirt = k.out(p.outputs[0])
    k = NT('Soil'); a = k.mix(k.attr('path'), k.mix(k.noise(3, 5), c(.03, .035, .01), c(.08, .065, .025)), k.mix(k.noise(9, 7), c(.07, .040, .021), c(.24, .155, .085))); soil = k.out(k.n('ShaderNodeBsdfPrincipled', {'Base Color': a, 'Roughness': 1}).outputs[0])
    xs = np.linspace(-11, 11, 221); ys = np.linspace(19, 41, 221); X, Y = np.meshgrid(xs, ys); x, y = X.ravel(), Y.ravel()
    z = terrain(x, y); _, _, r, _ = local(x, y); z = z-.5*(r < 1.35)
    q = np.arange(221*221).reshape(221, 221); f = np.stack([q[:-1, :-1], q[:-1, 1:], q[1:, 1:], q[1:, :-1]], -1).reshape(-1, 4)
    f = f[(r[f] > 1.25).all(1)]; obj('Ground', mesh('Ground', np.c_[x, y, z], f, soil, {'path': np.maximum(trod(x, y), 1-sm(1.9, 2.4, r))}))
    # 둔덕: 극좌표 격자. 테두리(r=1) 높이 = 구멍 평면
    na = 420; inn = np.array([.0, .3, .55, .7, .78, .84, .88, .91, .935, .955, .97, .985, .993, .997, .999, .9997]); ro = np.r_[inn, np.linspace(1, 2.05, 100)]
    th = np.linspace(0, 2*math.pi, na, endpoint=False); T, Rr = np.meshgrid(th, ro); t, r = T.ravel(), Rr.ravel()
    q = np.arange(len(ro)*na).reshape(len(ro), na); q2 = np.roll(q, -1, 1); f = np.stack([q[:-1], q[1:], q2[1:], q2[:-1]], -1).reshape(-1, 4)
    # (흙을 퍼낸 방향°, 크기, 퍼짐, 더미 높이, 덩이 잘기, 묵은 정도)
    MOUND = [(145, .95, .7, .30, 6, 0), (75, .86, 1.3, .06, 10, 1), (35, 1.0, .6, .36, 5, 0), (165, .88, 1.0, .12, 9, .8), (62, 1.0, .5, .30, 6, 0), (12, .94, .8, .22, 8, .4)]
    for i in range(6):
        off = i*17.3; e = np.c_[np.cos(t), np.sin(t), np.full(len(t), off)]
        wob = .012*nz(np.c_[np.cos(t)*2, np.sin(t)*2, 0*t+off], 2, 3); edge = 1.66+.16*nz(e, 1.4, 3)
        x, y = r*np.cos(t), r*np.sin(t); p = np.c_[x, y, 0*x+off]
        lobe = lambda deg, wd: np.exp(-((np.angle(np.exp(1j*(t-math.radians(deg)))))/wd)**2)
        dig, size, wd, hi, fine, old = MOUND[i]; L = lobe(dig, wd); edge = edge*size+.26*L-.12*lobe(dig+190, .9)
        prof = -DROP*1.25*sm(1.04, edge+.14, r)
        back = sm(-.25, .45, y/np.maximum(r, .01)); hump = np.exp(-((r-1.32-.1*L)/.21)**2)
        prof = prof+hump*back*(.04+hi*L)-.05*lobe(dig+150, .35)*sm(1, 1.1, r)*(1-sm(1.3, 1.7, r))
        amp = sm(.98, 1.14, r)*(1-.6*sm(edge, edge+.25, r))
        vor = np.array([noise.voronoi((a*fine, b*fine, off))[0][0] for a, b, _ in p])
        z = prof+amp*(.055*nz(p, 2.6, 5)*(1-.4*old)+.5/fine*(1-.6*old)*(.35-vor))+.012*nz(p, 9, 3)*sm(.95, 1.05, r)
        z = np.where(r < 1, -2.2*np.sqrt(np.clip(1-r**7, 0, 1)), z)
        rr = r+wob*sm(.8, 1, r); x, y = rr*np.cos(t), rr*np.sin(t)
        o = obj(f'Mound{i}', mesh(f'Mound{i}', np.c_[x, y, z], f, dirt, {'deep': np.where(r < .99999, np.clip(.25+(-z)/.30, 0, 1), 0), 'wet': (1-old)*np.clip(L+.25, 0, 1)*sm(1.75, 1.2, r)})); o.matrix_world = base.HOLE_MATRIX[i]
    # 흙덩이·자갈·잔뿌리
    def lump(sd, flat, rough):
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3, radius=1); o = bpy.context.object; m = o.data
        v = np.array([u.co[:] for u in m.vertices]); v = v*(1+rough*nz(v, 1.3, 4, sd))[:, None]*[1, .85, flat]
        m.vertices.foreach_set('co', v.ravel()); m.polygons.foreach_set('use_smooth', [True]*len(m.polygons)); bpy.data.objects.remove(o)
        m.attributes.new('deep', 'FLOAT', 'POINT'); m.attributes.new('wet', 'FLOAT', 'POINT'); return m
    k = NT('Pebble'); a = k.mix(k.n('ShaderNodeObjectInfo').outputs['Random'], c(.17, .14, .12), c(.42, .36, .30)); peb = k.out(k.n('ShaderNodeBsdfPrincipled', {'Base Color': a, 'Roughness': .7}).outputs[0])
    k = NT('Root'); root = k.out(k.n('ShaderNodeBsdfPrincipled', {'Base Color': c(.36, .24, .13), 'Roughness': .8}).outputs[0])
    ms = [lump(j*5, .75, .75) for j in range(8)]+[lump(60+j*5, .6, .25) for j in range(4)]
    for j, m in enumerate(ms): m.materials.append(dirt if j < 8 else peb)
    for j in range(5):                        # 잔뿌리: 가는 관
        v, f = [], []; p = np.zeros(3); d = rng.normal(size=3); d[2] = .2
        for s in range(12):
            w = .035*(1-s/13)
            v += [p+[0, w, 0], p+[w*.8, -w*.5, w*.6], p+[-w*.8, -w*.5, w*.6]]
            if s: a = 3*s; f += [(a-3+u, a-3+(u+1) % 3, a+(u+1) % 3, a+u) for u in range(3)]
            d = d+rng.normal(size=3)*.45; d[2] -= .12; d /= np.linalg.norm(d); p = p+d*.17
        ms.append(mesh(f'root{j}', v, f, root))
    P, S, I = [], [], []
    dg = bpy.context.evaluated_depsgraph_get()
    from mathutils.bvhtree import BVHTree
    for i in range(6):
        bv = BVHTree.FromObject(bpy.data.objects[f'Mound{i}'], dg); M = base.HOLE_MATRIX[i]
        dig, _, wd, _, _, old = MOUND[i]
        for j in range(int(900-560*old)):
            kind = rng.random(); s = .012+.066*rng.random()**(3.2+2*old)
            ra = 1.04+s*1.3+abs(rng.normal())*.36; a = rng.random()*6.283 if rng.random() < .4 else math.radians(dig)+rng.normal()*wd*.8
            if math.sin(a) < 0 and ra < 1.3: s = min(s, .03)
            h = bv.ray_cast(Vector((ra*math.cos(a), ra*math.sin(a), 1)), Vector((0, 0, -1)))[0]
            if not h: continue
            if kind > .985: s = .16+.1*rng.random(); I.append(rng.integers(12, 17))
            else: I.append(rng.integers(8, 12) if kind > .95 else rng.integers(0, 8))
            P.append(M@(h+Vector((0, 0, s*.25 if kind <= .985 else .01)))); S.append([s]*3)
    instancer('Clods', P, rng.random((len(P), 3))*[.6, .6, 6.28], S, I, coll('clod', ms))

# ---------- 식물 ----------
def tuft(name, mat, nb=24, rad=.12, wid=.017, bend=.34, seg=5):
    v, f, H, R = [], [], [], []
    for _ in range(nb):
        a, q = rng.random()*6.283, rad*math.sqrt(rng.random()); b = np.array([q*math.cos(a), q*math.sin(a), 0])
        dr = a+rng.normal()*1.1; d = np.array([math.cos(dr), math.sin(dr), 0]); h = .5+.5*rng.random(); be = bend*(.15+rng.random()**1.5)
        fa = rng.random()*3.1416; s = np.array([math.cos(fa), math.sin(fa), 0]); w = wid*(.6+.6*rng.random()); rr = rng.random(); o = len(v)
        for j in range(seg+1):
            t = j/seg; p = b+d*be*t**2+np.array([0, 0, h*(t-.28*be/bend*t**3)]); ww = w*(1-t**2.2)*(.75+.5*t)
            if j < seg: v += [p-s*ww, p+s*ww]; H += [t, t]; R += [rr, rr]
            else: v.append(p); H.append(1); R.append(rr)
        f += [(o+2*j, o+2*j+1, o+2*j+3, o+2*j+2) for j in range(seg-1)]+[(o+2*seg-2, o+2*seg-1, o+2*seg)]
    return mesh(name, v, f, mat, {'h': H, 'rnd': R})
def stem(v, f, H, h, bend, w=.006):
    o = len(v)
    for j in range(6):
        t = j/5; x = bend*t*t
        v += [(x-w, 0, h*t), (x+w, 0, h*t), (x, w*1.6, h*t)]; H += [0, 0, 0]
        if j: a = o+3*j; f += [(a-3+u, a-3+(u+1) % 3, a+(u+1) % 3, a+u) for u in range(3)]
    return np.array([bend, 0, h])
def flower(kind):
    """kind 0 데이지 1 노란꽃 2 토끼풀꽃. part 속성: 0 줄기 1 꽃잎 2 가운데"""
    v, f, H = [], [], []; h = .30+.12*rng.random(); t = stem(v, f, H, h, .05*rng.normal())
    if kind < 2:
        n, L, w = ((15, .066, .012), (6, .044, .02))[kind]; tl = np.array([.0, -.55, .83])     # 카메라 쪽으로 살짝 기운 꽃
        ax = np.array([1., 0, 0]); ay = np.cross(tl, ax)
        for i in range(n):
            a = i/n*6.283+rng.normal()*.06; d = ax*math.cos(a)+ay*math.sin(a); s = ax*-math.sin(a)+ay*math.cos(a); o = len(v); l = L*(.85+.25*rng.random()); dz = .012*rng.normal()
            for u, ww, z in ((.12, .4, 0), (.55, 1, .012), (.88, .8, .008), (1, .25, 0)): v += [t+d*l*u-s*w*ww+tl*(z+dz*u), t+d*l*u+s*w*ww+tl*(z+dz*u)]; H += [1, 1]
            f += [(o+2*j, o+2*j+1, o+2*j+3, o+2*j+2) for j in range(3)]
        cr, part, ce = (.021, .013)[kind], 2, t+tl*.008
    else: cr, part, ce = .034, 1, t
    o = len(v); nu, nv = 12, 7
    for j in range(nv):
        for i in range(nu):
            a, b = i/nu*6.283, j/(nv-1)*3.1416; rr = cr*(1+(.22*rng.random() if kind == 2 else .05*rng.random()))
            v.append(ce+rr*np.array([math.sin(b)*math.cos(a), math.sin(b)*math.sin(a), math.cos(b)])); H.append(part)
    f += [(o+j*nu+i, o+j*nu+(i+1) % nu, o+(j+1)*nu+(i+1) % nu, o+(j+1)*nu+i) for j in range(nv-1) for i in range(nu)]
    if kind == 2:                             # 토끼풀꽃: 위로 뻗친 잔꽃
        for _ in range(75):
            d = rng.normal(size=3); d[2] = abs(d[2])*.9-.25; d /= np.linalg.norm(d); a = np.cross(d, rng.normal(size=3)); a *= .008/np.linalg.norm(a); u = d+[0, 0, .45]; o = len(v)
            v += [ce+d*.02-a*.6, ce+d*.02+a*.6, ce+d*.036+u*.012+a, ce+d*.036+u*.022, ce+d*.036+u*.012-a]; H += [1]*5; f.append((o, o+1, o+2, o+3, o+4))
    petal = [(.85, .80, .72), (.80, .56, .10), (.74, .60, .58)][kind]
    def col(k):
        p = k.attr('part'); return k.mix(k.rng(p, 1.4, 1.6), k.mix(k.rng(p, .4, .6), c(.10, .17, .03), c(*petal)), c(.75, .36, .03))
    return mesh(f'fl{kind}', v, f, leafmat(f'Petal{kind}', col, .35, trans=(1.1, 1, .9)), {'part': H})
def clover(mat):
    v, f, H, R = [], [], [], []
    for _ in range(9):
        a, q = rng.random()*6.283, .13*math.sqrt(rng.random()); h = .13+.08*rng.random(); ce = np.array([q*math.cos(a), q*math.sin(a), h]); rr = rng.random()*.5; a0 = rng.random()*6
        for l in range(3):
            an = a0+l*2.094; d = np.array([math.cos(an), math.sin(an), .12]); s = np.array([-math.sin(an), math.cos(an), 0]); o = len(v)
            pr = [(0, 0), (.45, .8), (.8, 1), (1, .55), (.9, 0), (1, -.55), (.8, -1), (.45, -.8)]
            v.append(ce+d*.03); H.append(.55); R.append(rr)
            for u, w in pr: v.append(ce+d*.062*u+s*.03*w+np.array([0, 0, .012*abs(w)])); H.append(.75); R.append(rr)
            f += [(o, o+1+j, o+1+(j+1) % 8) for j in range(8)]
    return mesh('clover', v, f, mat, {'h': H, 'rnd': R})

def place(n, x0=-9.6, x1=9.6, y0=21.3, y1=38.2):
    x = rng.uniform(x0, x1, n); y = rng.uniform(y0, y1, n); k = np.abs(x) < y*.232+.7; return x[k], y[k]
def place_over(n, x0=-9.6, x1=9.6, y0=21.3, y1=38.2):
    """place()가 비워 둔 바깥. 밀도는 같게"""
    X, Y0 = 11.2, 19.8; n = int(n*(2*X*(y1-Y0))/((x1-x0)*(y1-y0))); x = rng.uniform(-X, X, n); y = rng.uniform(Y0, y1, n)
    k = ((np.abs(x) >= y*.232+.7) | (y < y0) | (np.abs(x) > x1)) & (np.abs(x) < y*.232*(1+2*OX)+.8); return x[k], y[k]
def cap(lx, ly, i):
    """구멍 앞에서 구멍을 가리지 않을 최대 풀 높이"""
    d = -ly-np.sqrt(np.clip(1-lx**2, 0, 1)); g = np.where(i < 3, .23, .31); side = sm(1.25, 2.1, np.abs(lx))
    return np.where(ly < .3, .10+g*np.clip(d, 0, 9)+side*.25, 9)
def build_over():
    """바깥에만 풀·앞 풀·숲을 더 심는다. 난수를 따로 써서 가운데는 달라지지 않는다"""
    global rng, place
    keep = rng, place; rng, place = np.random.default_rng(77), place_over
    build_plants(over=True); rng, place = keep
def build_plants(over=False):
    gm = leafmat('Grass', grass_col, .5, rough=.42); tufts = coll('tuft', [tuft(f'tuft{i}', gm) for i in range(14)])
    def lay(name, n, hf, edge0, edge1, tk):
        x, y = place(n); lx, ly, r, i = local(x, y); p = np.c_[x, y, 0*x]
        a = np.arctan2(ly, lx); e = nz(np.c_[np.cos(a)*1.4, np.sin(a)*1.4, i*17.3], 1, 3)*.16
        tr = trod(x, y); old = np.array([0, .6, 0, .4, 0, .12])[i]*(nz(p, 2.2, 2, 8) > .05)
        keep = rng.random(len(x)) < np.maximum(sm(edge0, edge1, r-e), old*(r > 1.12))*(1-tk*tr)*(1 if tk < 1 else sm(-.42, -.05, nz(p, .5, 3, 9))); x, y, lx, ly, r, i, p = (q[keep] for q in (x, y, lx, ly, r, i, p))
        h = np.minimum(hf(p, len(x)), cap(lx, ly, i)*(.8+.4*rng.random(len(x)))); h = h*(.45+.55*sm(1.45, 2.3, r))*(1-.6*trod(x, y)); ok = h > .05
        x, y, h = x[ok], y[ok], h[ok]; h *= 1-.35*sm(34.5, 36.5, y); n = len(x); s = (.75+.4*rng.random(n))*np.clip(h/.3, .55, 1.15)
        instancer(name, np.c_[x, y, terrain(x, y)-.02], np.c_[rng.normal(size=(n, 2))*.13, rng.random(n)*6.283], np.c_[s, s, h/.8], rng.integers(0, 14, n), tufts); print(name, n, 'tufts', n*24, 'blades')
    X_ = 'Over' if over else ''
    lay('GrassLow'+X_, 17000, lambda p, n: .15+.12*rng.random(n), 1.42, 1.75, .72)
    lay('GrassHigh'+X_, 9500, lambda p, n: (.20+.42*sm(-.15, .5, nz(p, .5, 3, 9)))*(.7+.55*rng.random(n)), 1.6, 2.2, 1)
    if over:                                  # 화면 앞 풀을 양옆으로 잇는다
        n = 110; fx = rng.uniform(.01, OX+.06, n); fx = np.where(rng.random(n) < .5, -fx, 1+fx); d = rng.uniform(13, 16, n); tip = .93+.05*sm(0, .08, np.minimum(np.abs(fx), np.abs(1-fx)))+rng.normal(size=n)*.015
        top = (.5-tip)/F*d; h = .62+.3*rng.random(n); s = .8+.4*rng.random(n)
        instancer('FrontOver', np.c_[(fx-.5)*ASPECT/F*d, d, top-h], np.c_[rng.normal(size=(n, 2))*.1, rng.random(n)*6.28], np.c_[s, s, h/.85], rng.integers(0, 14, n), tufts); return
    # 클로버 무리, 꽃 무리
    def clump(n, cen, spread):
        k = rng.integers(0, len(cen), n); return cen[k, 0]+rng.normal(size=n)*spread, cen[k, 1]+rng.normal(size=n)*spread*1.5
    def cents(n):
        x, y = place(n*6, y0=23, y1=36); r = local(x, y)[2]; k = r > 1.95; return np.c_[x, y][k][:n]
    x, y = clump(700, cents(8), .5); r = local(x, y)[2]; k = (r > 1.85) & (trod(x, y) < .3); x, y = x[k], y[k]; n = len(x); s = .8+.6*rng.random(n)
    def cc(k): return k.mix(k.attr('rnd'), c(.05, .15, .03), c(.12, .25, .05))
    instancer('Clover', np.c_[x, y, terrain(x, y)+.03], np.c_[rng.normal(size=(n, 2))*.15, rng.random(n)*6.28], np.c_[s, s, s], rng.integers(0, 4, n), coll('clover', [clover(leafmat('Clover', cc, .4)) for _ in range(4)]))
    fl = coll('flower', [flower(q) for q in (0, 0, 0, 1, 1, 2, 2)]); P, I = [], []
    at = lambda fx, d: np.array([[(fx-.5)*ASPECT/F*d, d]])
    for ce, ids, m, sp in ((at(.075, 32.2), (0, 1, 2), 60, .42), (at(.115, 30.2), (0, 1, 2), 16, .4), (at(.64, 30.4), (0, 1, 2), 26, .33), (at(.955, 29), (3, 4), 34, .4), (at(.90, 31), (3, 4), 12, .45),
                           (at(.37, 35.6), (3, 4), 22, .4), (at(.36, 29.3), (5, 6), 24, .4), (at(.87, 35.6), (5, 6), 18, .45), (cents(9), (0, 3, 6), 9, .3)):
        x, y = clump(m, ce, sp); P.append(np.c_[x, y]); I.append(rng.choice(ids, m))
    P, I = np.vstack(P), np.hstack(I); lx, ly, r, i = local(P[:, 0], P[:, 1]); k = (r > 1.95) & (cap(lx, ly, i) > .55) & (trod(P[:, 0], P[:, 1]) < .3); x, y = P[k].T; n = len(x); s = .85+.5*rng.random(n)
    instancer('Flowers', np.c_[x, y, terrain(x, y)], np.c_[rng.normal(size=(n, 2))*.12, rng.normal(size=n)*.5], np.c_[s, s, s*1.15], I[k], fl)
    # 화면 맨 아래의 흐린 앞 풀 (끝이 화면 y=tip에 오도록)
    n = 230; fx = rng.uniform(-.02, 1.02, n); d = rng.uniform(13, 16, n); ed = np.minimum(np.abs(fx), np.abs(1-fx))
    gap = np.min(np.abs(fx[:, None]-[.2, .5, .8]), 1); tip = .972-.03*sm(.07, .14, gap)-.10*sm(.10, .0, ed)+rng.normal(size=n)*.010
    top = (.5-tip)/F*d; h = .62+.3*rng.random(n); k = np.c_[(fx-.5)*ASPECT/F*d, d, top-h]; s = .8+.4*rng.random(n)
    instancer('Front', k, np.c_[rng.normal(size=(n, 2))*.1, rng.random(n)*6.28], np.c_[s, s, h/.85], rng.integers(0, 14, n), tufts)

# ---------- 먼 숲·하늘 ----------
def tree(kind, mat):
    v, f, R = [], [], []; n = 3200
    if kind < 3:                              # 둥근 활엽수
        bl = [(rng.normal()*.2, rng.normal()*.2, .45+.4*rng.random(), .2+.13*rng.random()) for _ in range(9)]
        q = np.array(bl)[rng.integers(0, 9, n)]; d = rng.normal(size=(n, 3)); d /= np.linalg.norm(d, axis=1)[:, None]; p = q[:, :3]+d*q[:, 3:]*(.8+.25*rng.random((n, 1))); sz = .026
    else:                                     # 침엽수
        t = rng.random(n)**.65; tier = 1-(t*8 % 1)*.45; a = rng.random(n)*6.283; q = t*.27*tier*np.sqrt(rng.uniform(.3, 1, n)); p = np.c_[q*np.cos(a), q*np.sin(a), 1.25*(1-t)+.02]; sz = .024
    for u in p:
        a, b = rng.normal(size=(2, 3))*sz*.75; o = len(v); v += [u-a, u+b, u+a, u-b]; f.append((o, o+1, o+2, o+3)); r = rng.random(); R += [r]*4
    return mesh(f'tree{kind}', v, f, mat, {'rnd': R}, False)
def build_far():
    for name, d, base_y, amp, hz, hc, n, sc, seed in (('A', 62, .345, .016, .24, (.50, .52, .46), 300, .95, 3), ('B', 105, .312, .020, .52, (.56, .62, .60), 420, 1.15, 8)):
        def col(k, near=(d < 80)): return k.mix(k.attr('rnd'), c(.03, .065, .018), c(.12, .13, .03) if near else c(.10, .11, .04))
        mat = leafmat('Tree'+name, col, .35, haze=hz, hc=hc); ts = coll('tree'+name, [tree(q, mat) for q in (0, 1, 2, 3, 4)])
        xh = d*ASPECT/2/F*1.12; prof = lambda x: (.5-(base_y-amp*(np.sin(x/xh*3.1+seed)+.5*np.sin(x/xh*7+seed*2))))/F*d
        x = rng.uniform(-xh, xh, n); dy = rng.uniform(0, 5, n)
        z = prof(x)-.10*(5-dy)-.35; s = sc*(.65+.6*rng.random(n)**2); con = nz(np.c_[x, 0*x, 0*x+seed], .22, 2) > .08
        instancer('Forest'+name, np.c_[x, d+dy, z], np.c_[0*x, 0*x, rng.random(n)*6.28], np.c_[s, s, s*1.05], np.where(con, rng.integers(3, 5, n), rng.integers(0, 3, n)), ts)
        g2 = np.random.default_rng(90+seed); n2 = n//7; x = g2.uniform(1, 1.16, n2)*xh*g2.choice((-1, 1), n2); dy = g2.uniform(0, 5, n2)  # 바깥 숲(가운데 난수는 그대로)
        s = sc*(.65+.6*g2.random(n2)**2); instancer('ForestOver'+name, np.c_[x, d+dy, prof(x)-.10*(5-dy)-.35], np.c_[0*x, 0*x, g2.random(n2)*6.28], np.c_[s, s, s*1.05], np.where(nz(np.c_[x, 0*x, 0*x+seed], .22, 2) > .08, g2.integers(3, 5, n2), g2.integers(0, 3, n2)), ts)
        xs = np.linspace(-xh*1.2, xh*1.2, 80); v = np.r_[np.c_[xs, 0*xs+d+5, prof(xs)-.1], np.c_[xs, 0*xs+d-3, prof(xs)-4]]; k = NT('Hill'+name)
        obj('Hill'+name, mesh('Hill'+name, v, [(i, i+1, i+81, i+80) for i in range(79)], k.out(k.n('ShaderNodeBsdfDiffuse', {0: c(.05, .08, .02)}).outputs[0], hz, hc)))
def fbm(h, w, cy, cx, o, sd):
    g = np.random.default_rng(sd); a = np.zeros((h, w)); am = 1; tot = 0
    for _ in range(o):
        G = g.random((int(cy)+3, int(cx)+3)); y = np.linspace(0, cy, h); x = np.linspace(0, cx, w); yi, xi = y.astype(int), x.astype(int); fy, fx = y-yi, x-xi; fy = (fy*fy*(3-2*fy))[:, None]; fx = (fx*fx*(3-2*fx))[None]
        a += am*((G[yi][:, xi]*(1-fx)+G[yi][:, xi+1]*fx)*(1-fy)+(G[yi+1][:, xi]*(1-fx)+G[yi+1][:, xi+1]*fx)*fy); tot += am; am *= .52; cy *= 2; cx *= 2
    return a/tot
SUNP = (.845, .205)
def sky_image(w=1920, h=1080):
    Y, X = np.mgrid[0:h, 0:w]; Y = Y/h; X = X/w; m = lambda a, b, t: a+(b-a)*t[..., None]; C = lambda *q: np.array(q, float)
    d = np.hypot((X-SUNP[0])*ASPECT, (Y-SUNP[1])*1.25); warm = np.exp(-(d/.55)**2)
    im = m(C(.42, .62, .84), C(.95, .95, .88), sm(0, .17, Y)); im = m(im, C(1.95, 1.36, .88), sm(.08, .28, Y)*(.72+.28*warm))
    im += warm[..., None]*C(.34, .24, .10)*sm(.0, .16, Y)[..., None]
    im += np.exp(-(d/.13)**2)[..., None]*C(.8, .55, .28)+np.exp(-(d/.045)**2)[..., None]*C(1.6, 1.25, .7)
    disc = sm(.0215, .0185, np.hypot((X-SUNP[0])*ASPECT, Y-SUNP[1])); im = m(im, C(9, 7, 4.2), disc)
    # 구름: 납작한 적운 띠. 해 쪽 가장자리가 밝다
    n = fbm(h, w, 17, 5, 7, 5); dn = .68*n+.32*fbm(h, w, 44, 15, 6, 6); bank = np.exp(-((Y-.185-.02*np.sin(X*5))/.042)**2)
    den = sm(.50, .66, dn+.15*bank-.05)*sm(.115, .16, Y)
    sh = np.roll(np.roll(den, 9, 0), -14, 1); lit = np.clip(den-sh, 0, 1); 
    cl = m(C(.86, .84, .84), C(2.1, 1.75, 1.4), np.clip(.35+.5*warm+1.1*lit, 0, 1)); cl += (lit*warm)[..., None]*C(1.6, .9, .4); im = m(im, cl, den*.82*(1-disc*.7))
    # 먼 산 네 겹
    x = np.arange(w)
    for j, (y0, a, cx, col, sd) in enumerate(((.232, .055, 3.2, (.60, .67, .72), 21), (.262, .045, 4.5, (.45, .53, .58), 34), (.288, .035, 6, (.33, .41, .43), 47), (.312, .028, 9, (.25, .32, .31), 52))):
        r = y0-a*(fbm(2, w, 1, cx, 7 if j < 2 else 8, sd)[0]-.5)*2+.018*np.exp(-((x/w-SUNP[0])/.09)**2)
        t = sm(-.0006, .0006, Y-r[None]); foot = np.clip((Y-r[None])/.075, 0, 1)
        cc = m(np.array(col)+0*im, C(1.3, 1.12, .88), np.clip(foot*.55+.45*warm**2, 0, 1))
        im = m(im, cc, t)
    return im
def build_sky():
    im = sky_image(); h, w, _ = im.shape; g = bpy.data.images.new('Sky', w, h, float_buffer=True, alpha=False); g.colorspace_settings.name = 'Linear Rec.709'
    a = np.ones((h, w, 4), np.float32); a[..., :3] = im[::-1]; g.pixels.foreach_set(a.ravel()); g.update(); g.filepath_raw = W+'sky.exr'; g.file_format = 'OPEN_EXR'; g.save()
    k = NT('SkyM'); mat = k.out(k.n('ShaderNodeEmission', {0: k.n('ShaderNodeTexImage', image=g, extension='MIRROR').outputs[0]}).outputs[0])
    m = mesh('SkyP', [unproject(-.15, 1.05, 900), unproject(1.15, 1.05, 900), unproject(1.15, -.05, 900), unproject(-.15, -.05, 900)], [(0, 1, 2, 3)], mat)
    uv = m.uv_layers.new(); 
    for l, q in zip(uv.data, ((-.15, -.05), (1.15, -.05), (1.15, 1.05), (-.15, 1.05))): l.uv = q
    o = obj('Sky', m)
    for q in ('diffuse', 'glossy', 'transmission', 'shadow', 'volume_scatter'): setattr(o, 'visible_'+q, False)

def maskmat():
    """구멍 좌표로 '앞쪽'만 흰색"""
    k = NT('MaskM'); p = k.n('ShaderNodeNewGeometry').outputs['Position']; tot = 0
    for h in HOLES:
        q = k.n('ShaderNodeVectorMath', {0: p, 1: tuple(h)}, operation='SUBTRACT').outputs[0]
        dot = lambda v: k.n('ShaderNodeVectorMath', {0: q, 1: v}, operation='DOT_PRODUCT').outputs['Value']
        x, y, z = dot((1, 0, 0)), dot((0, CS, SN)), dot((0, -SN, CS)); r = k.math('SQRT', k.math('ADD', k.math('MULTIPLY', x, x), k.math('MULTIPLY', y, y)))
        front = k.math('SUBTRACT', 1, k.rng(y, -.16, .0)); solid = k.math('MAXIMUM', k.rng(r, .975, .99), k.rng(z, .0, .02)); near = k.math('SUBTRACT', 1, k.rng(r, 3.0, 3.6))
        tot = k.math('MAXIMUM', tot, k.math('MULTIPLY', k.math('MULTIPLY', front, solid), near))
    e = k.n('ShaderNodeEmission', {0: c(1, 1, 1), 1: tot}); return k.out(e.outputs[0])

def build():
    s = base.reset(); build_sky(); build_far(); build_ground(); build_plants(); build_over(); maskmat().use_fake_user = True
    cam = base.setup(s, samples=80); d = cam.data.dof; d.use_dof = True; d.focus_distance = 28.5; d.aperture_fstop = 2.0
    bpy.data.objects['Sun'].data.energy = 10; bpy.data.objects['Key'].data.energy = 1.35; s.render.use_persistent_data = False
    bpy.ops.wm.save_as_mainfile(filepath=BLEND, compress=False)
def render(path, scale=1, samples=80, y=None):
    s = bpy.context.scene; r = s.render; r.resolution_percentage = 100; r.resolution_x, r.resolution_y = int(1920*scale), int(1080*scale); s.cycles.samples = samples; r.filepath = path
    if y: r.use_border = r.use_crop_to_border = True; r.border_min_x, r.border_max_x = 0, 1; r.border_min_y, r.border_max_y = 1-y[1]/1080, 1-y[0]/1080
    bpy.ops.render.render(write_still=True)
def rows(i, n, ov=16):
    e = np.linspace(0, 1080, n+1).astype(int); return max(0, e[i]-ov), min(1080, e[i+1]+ov)
def over(samples=64, sc=1, ov=48):
    s = bpy.context.scene; r = s.render; cam = s.camera.data; k = 1+OY; W2, H2 = round(1920*(1+2*OX)), round(1080*k); PX = round(1920*OX)
    cam.lens /= k; cam.shift_y = -OY/2/k; cam.dof.aperture_fstop /= k   # 가운데 배율과 흐림은 그대로, 아래로만 넓힌다
    r.resolution_x, r.resolution_y, r.resolution_percentage = W2, H2, int(100*sc); s.cycles.samples = samples; r.use_border = r.use_crop_to_border = True
    parts = {'l': (0, PX+ov, 0, 1080), 'r': (W2-PX-ov, W2, 0, 1080), 'b': (0, W2, 1080-ov, H2)}
    for n, (x0, x1, y0, y1) in parts.items():
        r.border_min_x, r.border_max_x, r.border_min_y, r.border_max_y = x0/W2, x1/W2, 1-y1/H2, 1-y0/H2; r.filepath = W+f'over_{n}.png'; bpy.ops.render.render(write_still=True)
    if sc != 1: return
    im = np.zeros((H2, W2, 3)); f = np.linspace(0, 1, ov)
    for n in 'lr': x0, x1, y0, y1 = parts[n]; im[y0:y1, x0:x1] = load(W+f'over_{n}.png')[..., :3]
    c = load(OUT+'back.png')[..., :3]; c = c[:1080, -1920-PX:][:, :1920] if c.shape[1] > 1920 else c   # 이미 넓힌 그림이면 가운데만
    w = np.ones(1920); w[:ov] = f; w[-ov:] = f[::-1]; a = im[:1080, PX:PX+1920]; im[:1080, PX:PX+1920] = a*(1-w)[None, :, None]+c*w[None, :, None]
    x0, x1, y0, y1 = parts['b']; b = load(W+'over_b.png')[..., :3]; w = np.ones(y1-y0); w[:ov] = f; im[y0:y1] = im[y0:y1]*(1-w)[:, None, None]+b*w[:, None, None]
    g = bpy.data.images.new('o', W2, H2); o = np.ones((H2, W2, 4), np.float32); o[..., :3] = im[::-1]; g.pixels.foreach_set(o.ravel()); g.filepath_raw = OUT+'back.png'; g.file_format = 'PNG'; g.save()
def load(p):
    g = bpy.data.images.load(p); g.colorspace_settings.name = 'Non-Color'; a = np.empty(g.size[0]*g.size[1]*4, np.float32); g.pixels.foreach_get(a); return a.reshape(g.size[1], g.size[0], 4)[::-1].copy()

if __name__ == '__main__':
    a = sys.argv[sys.argv.index('--')+1:]
    if a[0] in ('build', 'preview'): build()
    else: bpy.ops.wm.open_mainfile(filepath=BLEND)
    s = bpy.context.scene
    if a[0] == 'preview': render(W+'preview.png', 1/2, 14)
    if a[0] == 'crop': render(W+'crop.png', 1, 24, (int(a[1]), int(a[2])))
    if a[0] == 'tile': render(W+f'tile{a[1]}.png', 1, 64, rows(int(a[1]), int(a[2])))
    if a[0] == 'over': over(*([12, .4] if len(a) > 1 else []))
    if a[0] == 'mask':
        bpy.context.view_layer.material_override = bpy.data.materials['MaskM']; bpy.data.objects['Sky'].hide_render = True; s.world.node_tree.nodes.clear()
        s.cycles.use_denoising = False; s.cycles.max_bounces = 0; s.view_settings.view_transform = 'Standard'; s.view_settings.look = 'None'; s.render.image_settings.color_mode = 'BW'
        render(OUT+'front_mask.png' if len(a) < 2 else W+'mask.png', 1 if len(a) < 2 else 1/3, 48)
    if a[0] == 'stitch':
        n = int(a[1]); im = np.zeros((1080, 1920, 3)); wt = np.zeros((1080, 1, 1))
        for i in range(n):
            y0, y1 = rows(i, n); t = load(W+f'tile{i}.png')[..., :3]; w = np.ones(y1-y0)
            if y0: w[:32] = np.linspace(.01, 1, 32)
            if y1 < 1080: w[-32:] = np.linspace(1, .01, 32)
            im[y0:y1] += t*w[:, None, None]; wt[y0:y1] += w[:, None, None]
        im /= wt; g = bpy.data.images.new('o', 1920, 1080); o = np.ones((1080, 1920, 4), np.float32); o[..., :3] = im[::-1]
        g.pixels.foreach_set(o.ravel()); g.filepath_raw = OUT+'back.png'; g.file_format = 'PNG'; g.save()
