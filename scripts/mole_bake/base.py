"""두더지 게임 그림 굽기의 공통 기준: 카메라·조명·구멍 위치. 모든 렌더가 이 파일을 import 한다.
굽는 순서(Blender 5.3, 결과는 이 폴더의 out/, 중간 파일은 wip/. 둘 다 git 제외):
  env.py(build → tile → mask → stitch → over), mole.py(normal·gold 0~15), fx.py → fx_pack.py → fx_tint.py
  마지막으로 scripts/pack_mole.py out/mole out/env out/fx_final
카메라는 원점, +Y를 본다, Z가 위. 화면은 16:9. 1 단위 = 구멍 반지름."""
import bpy, math
from mathutils import Vector, Matrix
F = 3.9              # 초점거리(화면 높이 단위)
ASPECT = 16 / 9
LAYOUT = [(.25, .47, .78), (.5, .47, .78), (.75, .47, .78), (.2, .8, 1), (.5, .8, 1), (.8, .8, 1)]  # 화면 비율 x,y, 크기
R = .15              # 앞줄 구멍 반지름 / 화면 높이
def unproject(fx, fy, depth):
    return Vector(((fx - .5) * ASPECT / F * depth, depth, (.5 - fy) / F * depth))
HOLES = [unproject(x, y, F / (R * s)) for x, y, s in LAYOUT]   # 구멍 중심 월드 좌표(반지름은 모두 1)
SLOPE = math.atan2(HOLES[0].z - HOLES[3].z, HOLES[0].y - HOLES[3].y)  # 풀밭이 카메라 쪽으로 기울어진 각(약 17도)
NORMAL = Vector((0, -math.sin(SLOPE), math.cos(SLOPE)))
def ground_z(y): return HOLES[3].z + (y - HOLES[3].y) * math.tan(SLOPE)   # 풀밭 평면. y≈37에서 언덕 마루(화면 y≈.36)
HOLE_MATRIX = [Matrix.Translation(h) @ Matrix.Rotation(SLOPE, 4, 'X') for h in HOLES]  # 구멍 바닥 좌표계
def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    return bpy.context.scene
def setup(scene, width=1920, height=1080, samples=48, transparent=False, engine='CYCLES'):
    cam = bpy.data.objects.new('Cam', bpy.data.cameras.new('Cam'))
    cam.data.sensor_fit = 'VERTICAL'; cam.data.sensor_height = 24; cam.data.lens = F * 24
    cam.data.clip_end = 5000; cam.rotation_euler = (math.pi / 2, 0, 0)
    scene.collection.objects.link(cam); scene.camera = cam
    def sun(name, frm, color, strength, angle):
        o = bpy.data.objects.new(name, bpy.data.lights.new(name, 'SUN'))
        o.data.color = color; o.data.energy = strength; o.data.angle = math.radians(angle)
        o.rotation_euler = Vector(frm).to_track_quat('Z', 'Y').to_euler(); scene.collection.objects.link(o); return o
    sun('Sun', (.62, .62, .48), (1, .72, .42), 6, 2)        # 오른쪽 뒤의 낮은 해(황금빛 테두리)
    sun('Key', (-.45, -.8, .55), (1, .9, .78), 2.2, 25)     # 왼쪽 앞의 부드러운 빛(얼굴이 읽히게)
    w = scene.world or bpy.data.worlds.new('W'); scene.world = w; w.use_nodes = True
    bg = next(n for n in w.node_tree.nodes if n.type == 'BACKGROUND') if any(n.type == 'BACKGROUND' for n in w.node_tree.nodes) else None
    if bg: bg.inputs[0].default_value = (.42, .5, .72, 1); bg.inputs[1].default_value = .7
    r = scene.render; r.engine = engine; r.resolution_x, r.resolution_y, r.resolution_percentage = width, height, 100
    r.film_transparent = transparent; r.image_settings.file_format = 'PNG'; r.image_settings.color_mode = 'RGBA' if transparent else 'RGB'
    if engine == 'CYCLES':
        scene.cycles.samples = samples; scene.cycles.use_denoising = True; scene.cycles.use_adaptive_sampling = True
        scene.cycles.max_bounces = 5; scene.cycles.transparent_max_bounces = 16
    scene.view_settings.view_transform = 'AgX'
    try: scene.view_settings.look = 'AgX - Medium High Contrast'
    except TypeError: pass
    return cam
def frame_sprite(scene, hole=4, px=512):
    """스프라이트 틀: 한 변 = 구멍 반지름 3.2배인 정사각형, 구멍 중심이 (0.5, 0.80). 앞줄 가운데 구멍 기준"""
    fx, fy, s = LAYOUT[hole]; side = 3.2 * R * s
    scale = 1 / side; cam = scene.camera.data
    cam.lens = F * 24 * scale
    cy = (fy - .5) + (0.5 - .80) * side      # 틀 중심의 화면 y(높이 단위, 아래가 +)
    cam.shift_y = -cy * scale; cam.shift_x = (fx - .5) * ASPECT * scale
    scene.render.resolution_x = scene.render.resolution_y = px
