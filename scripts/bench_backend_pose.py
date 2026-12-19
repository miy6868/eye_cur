#!/usr/bin/env python
"""백엔드 머리 자세·눈 판정 벤치마크(카메라 없이 가상 얼굴 랜드마크로 잰다).

    .venv/bin/python scripts/bench_backend_pose.py [--trials 40] [--users 40]

벤치마크 1: 머리 자세 · 시선 기하 정확도
  기존 tracker.face_warp(6점 EPnP, 초점거리 1.0×) ↔ 새 backend.head_pose(12점 강건 풀이, 초점거리 0.82×).
  yaw ±15/25/35°, pitch ±15/25°, roll ±15/25°, 극단 조합 자세 × 동아시아 얼굴 변형(낮은 콧대, 눈 구석 간격, 좌우 비대칭, 크기)
  × 가림 쪽 눈 랜드마크 잡음(고개를 돌릴수록 먼 눈이 2.5~4배 더 흔들림).
벤치마크 2: 작은 눈 · 위로만 올라가는 기준(ratchet) · 깜빡임·눈 놓침 모의
  gestures.EyeState(와 있으면 eye_preprocess 도우미) 판정이 작은 눈(EAR 0.08~0.14)을 얼마나 잘못 '감는 중'으로 보는지 잰다.

새 모듈(backend/head_pose.py, backend/eye_preprocess.py 등)이 없거나 쓰는 도중 깨져 있으면 그 부분만 건너뛰고
기준(기존 방식)만 돌린 뒤 종료 코드 0으로 끝난다. 모듈이 생기면 같은 명령이 자동으로 나란히 비교한다.
주의: 오차의 종류와 크기는 가정이다. 실제 효과는 실제 카메라 기록으로 확인한다.
"""
import argparse
import importlib
import importlib.util
import inspect
import math
import subprocess
import sys
import time
import traceback
import types
from pathlib import Path

# 어느 폴더에서 실행해도 backend.*를 찾도록 저장소 폴더를 앞에 둔다
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import cv2
import numpy as np

# ─────────────────────────── 모듈 감지 ───────────────────────────
MODULES = [
    ("backend.tracker", "기준 face_warp(6점 EPnP)·FACE_3D·FACE_IDS"),
    ("backend.head_pose", "새 머리 자세(12점 강건 풀이)"),
    ("backend.gaze_geometry", "시선 → 평면 교점"),
    ("backend.gestures", "눈·입 판정 EyeState"),
    ("backend.eye_preprocess", "다점 EAR · 홍채 · 눈별 가시성"),
    ("backend.intrinsics", "estimate_camera_matrix(초점거리 추정)"),
    ("backend.small_eye", "작은 눈 도우미(선택)"),
]


def load_modules():
    """모듈마다 (찾음, 불러옴, 오류)를 돌려준다. 하나가 깨져도 나머지는 계속 쓴다."""
    loaded, status = {}, {}
    for name, role in MODULES:
        try:
            spec = importlib.util.find_spec(name)
        except Exception as error:  # 부모 패키지 문제 등
            spec, status[name] = None, ("읽기 실패", f"{type(error).__name__}: {error}", role)
        if spec is None:
            status.setdefault(name, ("대기(없음)", "", role))
            continue
        try:
            loaded[name] = importlib.import_module(name)
            status[name] = ("감지됨", "", role)
        except Exception as error:
            status[name] = ("읽기 실패", f"{type(error).__name__}: {str(error).splitlines()[0] if str(error) else ''}", role)
    return loaded, status


MOD, STATUS = load_modules()
tracker = MOD.get("backend.tracker")
head_pose = MOD.get("backend.head_pose")
gaze_geometry = MOD.get("backend.gaze_geometry")
gestures = MOD.get("backend.gestures")
eye_preprocess = MOD.get("backend.eye_preprocess")
intrinsics = MOD.get("backend.intrinsics")
small_eye = MOD.get("backend.small_eye")

# ─────────────────────────── 표 도우미 ───────────────────────────


def table(headers, rows):
    line = lambda cells: "| " + " | ".join(str(c) for c in cells) + " |"
    return "\n".join([line(headers), line(["---"] * len(headers)), *[line(r) for r in rows]])


def pct(values, q):
    values = [v for v in values if v is not None and math.isfinite(v)]
    return float(np.percentile(values, q)) if values else float("nan")


def fnum(value, digits=1):
    return "-" if value is None or not math.isfinite(value) else f"{value:.{digits}f}"


def say(text=""):
    print(text, flush=True)


# ─────────────────────────── 얼굴 모형 ───────────────────────────
# ETH-XGaze 얼굴 틀(mm): 눈 구석 4 + 코 구석 2. 좌표 규약: +x 오른쪽, +y 아래, +z 머리 뒤쪽(카메라에서 멀어지는 쪽)
CORE6 = np.array([
    [-46.509499, -38.327095, 36.416004], [-17.760721, -32.585197, 29.076157],
    [18.043911, -30.956823, 29.062967], [44.737587, -34.107872, 36.732437],
    [-10.611665, 12.958349, 21.622765], [11.289630, 13.864244, 21.837900],
])
if tracker is not None and hasattr(tracker, "FACE_3D"):
    CORE6 = np.asarray(tracker.FACE_3D, dtype=np.float64)
IDS6 = list(getattr(tracker, "FACE_IDS", [33, 133, 362, 263, 98, 327]))
# 콧대·코끝·이마·관자(168, 6, 1, 10, 234, 454): backend/head_pose.py와 같은 모양의 평균 얼굴
EXTRA6 = np.array([[0.0, -37.0, 23.5], [0.0, -29.5, 19.5], [0.0, 8.5, 5.5], [0.0, -80.0, 32.0],
                   [-73.0, -4.0, 85.0], [73.0, -4.0, 85.0]])
IDS_EXTRA = [168, 6, 1, 10, 234, 454]
EYE_DEPTH_MM = 12.0   # 두 눈 구석 중점에서 안구 회전 중심까지 머리 안쪽(+z)으로 들어간 거리
# 눈별 랜드마크(MediaPipe): 영상 왼쪽 눈 33(바깥)→133(안쪽), 오른쪽 눈 362(안쪽)→263(바깥). 눈꺼풀 쌍은 구석에서 35·50·65% 지점
EYES = (
    {"corners": (33, 133), "core": (0, 1), "pairs": ((160, 144), (159, 145), (158, 153)), "iris": 468, "ring": (469, 470, 471, 472)},
    {"corners": (362, 263), "core": (2, 3), "pairs": ((385, 380), (386, 374), (387, 373)), "iris": 473, "ring": (474, 475, 476, 477)},
)
LID_FRACTIONS = (0.35, 0.50, 0.65)
LID_SHAPE = np.array([4 * u * (1 - u) for u in LID_FRACTIONS])   # 포물선 눈꺼풀: 가운데 1, 양옆 0.91
IRIS_RADIUS_MM = 5.9
SHAPE_MEAN = float(LID_SHAPE.mean())                              # 다점 EAR = SHAPE_MEAN × 최대 열림 ÷ 눈 너비

WIDTH, HEIGHT = 1280, 720
TRUE_FOCAL = 0.78 * WIDTH   # 실제 웹캠: 영상 너비의 약 0.78배(가정)


def camera_matrix(focal_factor, width=WIDTH, height=HEIGHT):
    focal = focal_factor * max(width, height)
    return np.array([[focal, 0.0, width / 2], [0.0, focal, height / 2], [0.0, 0.0, 1.0]])


def rot_x(a):
    return np.array([[1, 0, 0], [0, math.cos(a), -math.sin(a)], [0, math.sin(a), math.cos(a)]])


def rot_y(a):
    return np.array([[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]])


def rot_z(a):
    return np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0], [0, 0, 1]])


def head_rotation(yaw, pitch, roll):
    """얼굴 틀 → 카메라 회전. 정면이면 단위 행렬. yaw +: 얼굴이 영상 오른쪽을 향함, pitch +: 아래로 숙임."""
    d = math.radians
    return rot_y(-d(yaw)) @ rot_x(d(pitch)) @ rot_z(-d(roll))


def head_angles(rotation):
    """backend/tracker.face_warp·head_pose.head_angles와 같은 부호 규약(yaw, pitch, roll 도)."""
    head_x = rotation[:, 0]
    face_dir = -rotation[:, 2]
    return (math.degrees(math.atan2(face_dir[0], -face_dir[2])), math.degrees(math.atan2(face_dir[1], -face_dir[2])),
            math.degrees(math.atan2(head_x[1], head_x[0])))


def wrap_deg(a):
    return (a + 180.0) % 360.0 - 180.0


class Face:
    """동아시아 얼굴 변형을 준 가상 얼굴. points = 478점의 얼굴 틀 좌표(mm), 눈 윤곽은 열림 값으로 다시 채운다."""

    def __init__(self, rng, perturb=True):
        p12 = np.vstack([CORE6, EXTRA6]).copy()
        self.scale = 1.0
        if perturb:
            # 낮은 콧대: 코 점이 눈 평면 쪽으로 20~35% 물러난다(코가 덜 튀어나옴)
            eye_z = p12[:4, 2].mean()
            shallow = rng.uniform(0.20, 0.35)
            for i in (4, 5, 6, 7, 8):
                p12[i, 2] += shallow * (eye_z - p12[i, 2])
            # 눈 구석 간격 ±12%
            p12[:4, 0] *= 1.0 + rng.uniform(-0.12, 0.12)
            # 좌우 비대칭: 얼굴 왼쪽(x<0)과 오른쪽이 앞뒤·위아래로 조금씩 다르다
            tilt = np.array([0.0, rng.normal(0, 1.5), rng.normal(0, 2.0)])
            side = np.sign(p12[:, 0])
            p12 += 0.5 * side[:, None] * tilt[None, :]
            # 전체 크기 ±10%
            self.scale = rng.uniform(0.90, 1.10)
            p12 *= self.scale
        self.p12 = p12
        self.ids = IDS6 + IDS_EXTRA
        base = np.tile(p12[:, :].mean(axis=0), (478, 1)) + rng.normal(0, [25, 30, 8], size=(478, 3)) * self.scale
        for k, i in enumerate(self.ids):
            base[i] = p12[k]
        self.base = base
        self.center = (p12[:4].mean(axis=0) + p12[4:6].mean(axis=0)) / 2
        self.eye_mid = p12[:4].mean(axis=0)

    def with_eyes(self, ears, far=None):
        """눈별 다점 EAR(ears = [왼쪽, 오른쪽])로 눈꺼풀·홍채 점을 채운 478×3 얼굴 틀 좌표."""
        points = self.base.copy()
        for k, eye in enumerate(EYES):
            a, b = self.p12[eye["core"][0]], self.p12[eye["core"][1]]
            width = float(np.linalg.norm(b - a))
            gap = max(ears[k], 0.0) * width / SHAPE_MEAN   # 가운데에서 위·아래 눈꺼풀 사이 최대 간격(mm)
            for (up, low), u, shape in zip(eye["pairs"], LID_FRACTIONS, LID_SHAPE):
                spot = a + u * (b - a)
                forward = -3.0 * shape * self.scale        # 눈꺼풀 가장자리는 구석보다 조금 앞
                points[up] = spot + np.array([0.0, -0.6 * gap * shape, forward])
                points[low] = spot + np.array([0.0, 0.4 * gap * shape, forward])
            points[eye["corners"][0]], points[eye["corners"][1]] = a, b
            centre = (a + b) / 2 + np.array([0.0, 0.0, -9.0 * self.scale])
            points[eye["iris"]] = centre
            r = IRIS_RADIUS_MM * self.scale
            for ring, d in zip(eye["ring"], ((r, 0, 0), (-r, 0, 0), (0, r, 0), (0, -r, 0))):
                points[ring] = centre + np.array(d)
        return points


def project(points_cam, camera):
    return (camera @ (points_cam / points_cam[:, 2:3]).T).T[:, :2]


def landmark_sigma(face_x_sign, yaw, near=0.6, far_gain=3.0):
    """점별 잡음(px). 고개를 돌릴수록 먼 쪽(yaw와 같은 부호의 x) 점이 near × (1 ~ far_gain)배 흔들린다."""
    ramp = min(1.0, abs(yaw) / 25.0)
    far_mask = (face_x_sign == np.sign(yaw)) & (yaw != 0)
    return near * np.where(far_mask, 1.0 + (far_gain - 1.0) * ramp, 1.0)


# ─────────────────────────── 벤치마크 1 ───────────────────────────
BUCKETS = [
    ("정면(0°)", lambda r: (r.normal(0, 1.5), r.normal(0, 1.5), r.normal(0, 1.5))),
    ("yaw ±15°", lambda r: (r.choice([-1, 1]) * r.uniform(10, 15), r.normal(0, 1.5), r.normal(0, 1.5))),
    ("yaw ±25°", lambda r: (r.choice([-1, 1]) * r.uniform(20, 25), r.normal(0, 1.5), r.normal(0, 1.5))),
    ("yaw ±35°", lambda r: (r.choice([-1, 1]) * r.uniform(30, 35), r.normal(0, 1.5), r.normal(0, 1.5))),
    ("pitch ±15°", lambda r: (r.normal(0, 1.5), r.choice([-1, 1]) * r.uniform(10, 15), r.normal(0, 1.5))),
    ("pitch ±25°", lambda r: (r.normal(0, 1.5), r.choice([-1, 1]) * r.uniform(20, 25), r.normal(0, 1.5))),
    ("roll ±15°", lambda r: (r.normal(0, 1.5), r.normal(0, 1.5), r.choice([-1, 1]) * r.uniform(10, 15))),
    ("roll ±25°", lambda r: (r.normal(0, 1.5), r.normal(0, 1.5), r.choice([-1, 1]) * r.uniform(20, 25))),
    ("극단 조합(yaw 30±·pitch 20±·roll 20±)", lambda r: (r.choice([-1, 1]) * r.uniform(25, 35), r.choice([-1, 1]) * r.uniform(15, 25),
                                                         r.choice([-1, 1]) * r.uniform(15, 25))),
]


class Estimator:
    """이름·초점거리 가정·풀이 함수를 묶는다. run(points, camera) → (head dict, 회전 R, 이동 t, 템플릿 6점)"""

    def __init__(self, key, label, focal, kind):
        self.key, self.label, self.focal, self.kind = key, label, focal, kind
        self.state = None

    def reset(self):
        self.state = head_pose.HeadPoseEstimator() if self.kind == "tracked" else None


def solve_baseline(points, camera):
    """tracker.face_warp. 안에서 쓰는 마지막 cv2.solvePnP의 rvec·tvec을 가로채 재투영에 쓴다."""
    captured = {}
    original = cv2.solvePnP

    def spy(*args, **kwargs):
        out = original(*args, **kwargs)
        captured["rvec"], captured["tvec"] = out[1], out[2]
        return out

    cv2.solvePnP = spy
    try:
        _, head = tracker.face_warp(points, camera, np.zeros(5))
    finally:
        cv2.solvePnP = original
    rotation = cv2.Rodrigues(captured["rvec"])[0]
    return head, rotation, np.asarray(captured["tvec"], dtype=np.float64).reshape(3), CORE6


def solve_new(points, camera, estimator=None, stamp_ms=None):
    """backend.head_pose. 이름이 달라져도 쓰도록 solve_head_pose → estimate_head_pose → face_warp 순으로 찾는다."""
    if estimator is not None:
        out = estimator.solve(points, camera, np.zeros(5), stamp_ms)
    else:
        fn = next((getattr(head_pose, n) for n in ("solve_head_pose", "estimate_head_pose", "face_warp") if hasattr(head_pose, n)), None)
        if fn is None:
            raise RuntimeError("head_pose에서 풀이 함수를 찾지 못함")
        out = fn(points, camera, np.zeros(5))
    head = out[1] if isinstance(out, tuple) else out
    rotation = np.asarray(head["headRotation"], dtype=np.float64).reshape(3, 3) if "headRotation" in head else None
    template = CORE6
    if estimator is not None:
        try:
            template = np.asarray(estimator.model.template(True))[:6]
        except Exception:
            template = CORE6
    translation = None
    if rotation is not None:
        center_model = (template[:4].mean(axis=0) + template[4:6].mean(axis=0)) / 2
        translation = np.asarray(head["faceCenter"], dtype=np.float64) - rotation @ center_model
    return head, rotation, translation, template


def bench_pose(trials, rng):
    say("## 벤치마크 1 — 머리 자세 · 시선 기하 정확도\n")
    if tracker is None:
        say(f"- backend.tracker를 불러오지 못해 기준 face_warp가 없습니다({STATUS['backend.tracker'][1] or STATUS['backend.tracker'][0]}). 이 벤치마크를 건너뜁니다.\n")
        return
    estimators = [Estimator("old10", "기존 face_warp · 초점 1.0×", 1.0, "base"),
                  Estimator("old82", "기존 face_warp · 초점 0.82×", 0.82, "base"),
                  Estimator("old78", "기존 face_warp · 참 초점 0.78×(기준선)", 0.78, "base")]
    if head_pose is not None:
        estimators += [Estimator("new10", "head_pose 12점 · 초점 1.0×", 1.0, "new"),
                       Estimator("new82", "head_pose 12점 · 초점 0.82×", 0.82, "new"),
                       Estimator("new78", "head_pose 12점 · 참 초점 0.78×(기준선)", 0.78, "new"),
                       Estimator("trk82", "head_pose + 추적·얼굴 학습 · 초점 0.82×", 0.82, "tracked")]
    # estimate_camera_matrix가 있으면 새 기본 초점 가정이 정말 0.82인지 확인해 표시한다
    new_prior = 0.82
    if intrinsics is not None and hasattr(intrinsics, "estimate_camera_matrix"):
        try:
            new_prior = float(intrinsics.estimate_camera_matrix(WIDTH, HEIGHT)[0, 0] / max(WIDTH, HEIGHT))
        except Exception:
            pass
    for est in estimators:
        if est.key.endswith("82"):
            est.focal = new_prior
            est.label = est.label.replace("0.82", f"{new_prior:.2f}")
    true_camera = camera_matrix(TRUE_FOCAL / WIDTH)
    results = {est.key: {b[0]: [] for b in BUCKETS} for est in estimators}
    fails = {est.key: {b[0]: [0, 0] for b in BUCKETS} for est in estimators}
    times = {est.key: [] for est in estimators}
    for name, sampler in BUCKETS:
        for _ in range(trials):
            face = Face(rng)
            yaw_t, pitch_t, roll_t = sampler(rng)
            rotation = head_rotation(yaw_t, pitch_t, roll_t)
            truth_angles = head_angles(rotation)
            true_center = np.array([rng.uniform(-40, 40), rng.uniform(-30, 30), rng.uniform(450, 650)])
            translation = true_center - rotation @ face.center
            points3d = face.with_eyes([0.27, 0.27])
            cam3d = (rotation @ points3d.T).T + translation
            clean = project(cam3d, true_camera)
            sigma = landmark_sigma(np.sign(points3d[:, 0]), truth_angles[0], far_gain=rng.uniform(2.5, 4.0))
            eye_true = (rotation @ (face.eye_mid + np.array([0.0, 0.0, EYE_DEPTH_MM * face.scale])) + translation)
            true_center_point = (rotation @ face.center) + translation
            target = np.array([rng.uniform(-170, 170), rng.uniform(15, 200), 0.0])
            to_eye = eye_true - target
            vector_true = to_eye / np.linalg.norm(to_eye)   # UniGaze 규칙: 실제 시선의 반대 방향(눈 − 목표)
            noise_frames = [rng.normal(0, 1, size=clean.shape) * sigma[:, None] for _ in range(6)]
            for est in estimators:
                est.reset()
                camera = camera_matrix(est.focal)
                frames = 6 if est.kind == "tracked" else 1
                head = rot_est = trans_est = template = None
                observed = None
                started = time.perf_counter()
                try:
                    for f in range(frames):
                        observed = clean + noise_frames[-1 - f if est.kind == "tracked" else -1]
                        if est.kind == "base":
                            head, rot_est, trans_est, template = solve_baseline(observed, camera)
                        elif est.kind == "new":
                            head, rot_est, trans_est, template = solve_new(observed, camera)
                        else:
                            head, rot_est, trans_est, template = solve_new(observed, camera, est.state, stamp_ms=f * 33.3)
                    ok = True
                except Exception:
                    ok = False
                times[est.key].append((time.perf_counter() - started) * 1000 / frames)
                fails[est.key][name][1] += 1
                if not ok:
                    fails[est.key][name][0] += 1
                    continue
                row = {}
                # 2D 재투영: 추정한 자세로 코어 6점 틀을 이 카메라 가정으로 투영해 관측한 6점과 비교
                if rot_est is not None and trans_est is not None:
                    model_cam = (rot_est @ np.asarray(template).T).T + trans_est
                    projected = project(model_cam, camera)
                    row["reproj"] = float(np.sqrt(np.mean(np.sum((projected - observed[IDS6]) ** 2, axis=1))))
                centre = np.asarray(head["faceCenter"], dtype=np.float64)
                row["center"] = float(np.linalg.norm(centre - true_center_point))
                row["depth"] = float(abs(centre[2] - true_center_point[2]))
                row["angle"] = float(math.sqrt((head["headYaw"] - truth_angles[0]) ** 2 + (head["headPitch"] - truth_angles[1]) ** 2
                                               + wrap_deg(head["headRoll"] - truth_angles[2]) ** 2))
                # 시선 평면 교점 오차: 추정한 정규화 회전 기준에서 '완벽한 시선 모델'이 낸 각도를 gaze_inputs로 되돌려 목표와 비교
                if gaze_geometry is not None:
                    try:
                        transform = np.asarray(head["normRotation"], dtype=np.float64).reshape(3, 3)
                        n = transform @ vector_true
                        gaze = [math.atan2(n[0], n[2]), math.asin(max(-1.0, min(1.0, n[1])))]
                        values = gaze_geometry.gaze_inputs(gaze, head)
                        for key, field in (("plane_face", "gazePlane"), ("plane_eye", "gazeEyePlane")):
                            if field in values:
                                row[key] = float(np.hypot(values[field][0] - target[0], values[field][1] - target[1]))
                        row["plane"] = row.get("plane_eye", row.get("plane_face"))
                    except Exception:
                        pass
                results[est.key][name].append(row)
    pooled = lambda key, field: [r[field] for b in BUCKETS for r in results[key][b[0]] if r.get(field) is not None]
    # 표 A: 초점거리 가정 × 방식(모든 자세 합침)
    rows = []
    for est in estimators:
        total = sum(fails[est.key][b[0]][1] for b in BUCKETS)
        failed = sum(fails[est.key][b[0]][0] for b in BUCKETS)
        rows.append([est.label, f"{failed / max(total, 1) * 100:.1f}", fnum(pct(pooled(est.key, "reproj"), 50)), fnum(pct(pooled(est.key, "center"), 50)),
                     fnum(pct(pooled(est.key, "depth"), 50)), fnum(pct(pooled(est.key, "angle"), 50)),
                     fnum(pct(pooled(est.key, "plane_face"), 50)), fnum(pct(pooled(est.key, "plane_eye"), 50)), fnum(float(np.median(times[est.key])), 2)])
    say(f"가상 얼굴 {trials}개 × 자세 {len(BUCKETS)}묶음, 해상도 {WIDTH}×{HEIGHT}, 실제 초점 {TRUE_FOCAL / WIDTH:.2f}×너비. 모든 자세 합친 **중앙값**.\n")
    say("### 방식 × 초점거리 가정(자세 전체)\n")
    say(table(["방식", "자세 실패(%)", "2D 재투영 RMS(px)", "얼굴 중심 오차(mm)", "깊이 오차(mm)", "각도 오차(°)",
               "시선 평면 오차·얼굴 원점(mm)", "시선 평면 오차·눈 원점(mm)", "지연(ms/프레임)"], rows) + "\n")
    say("- 평면 오차는 '완벽한 시선 모델'을 가정하고 자세 추정 오차만 잰 값이다. 눈 원점은 새 head_pose만 낸다(기존은 얼굴 중심뿐).\n")
    # 표 B/C: 자세별 기존(초점 1.0×) → 새(0.82×) 또는 기존 0.82×만
    old, new = "old10", ("new82" if head_pose is not None else "old82")
    names = {"old10": "기존(face_warp · 1.0×)", "new82": "새(head_pose · 0.82×)", "old82": "기존(face_warp · 0.82×)"}
    for title, q in (("중앙값", 50), ("P90", 90)):
        body = []
        for name, _ in BUCKETS:
            cells = [name]
            fo, fn = fails[old][name], fails[new][name]
            cells.append(f"{fo[0] / max(fo[1], 1) * 100:.0f} → {fn[0] / max(fn[1], 1) * 100:.0f}")
            for field in ("reproj", "center", "depth", "angle", "plane"):
                a = pct([r[field] for r in results[old][name] if r.get(field) is not None], q)
                b = pct([r[field] for r in results[new][name] if r.get(field) is not None], q)
                cells.append(f"{fnum(a)} → {fnum(b)}")
            body.append(cells)
        say(f"### 자세별 {title}: {names[old]} → {names[new]}\n")
        say(table(["자세", "실패율(%)", "2D 재투영 RMS(px)", "얼굴 중심(mm)", "깊이(mm)", "각도(°)", "시선 평면(mm)"], body) + "\n")
    if head_pose is None:
        say(f"- backend.head_pose {STATUS['backend.head_pose'][0]}: 위 표는 기존 face_warp만 보여 줍니다(초점 1.0× / 0.82× / 0.78× 비교).\n")


# ─────────────────────────── 벤치마크 2 ───────────────────────────
FPS = 30
HEAD_DEFAULTS = (None, None, None)   # git HEAD gestures의 원래 문턱값(eye_variants가 채운다)


def ear2(points, k):
    """tracker.eye_ratio와 같은 식(눈꺼풀 쌍 2개). tracker가 있으면 그것을 그대로 쓴다."""
    ids = [33, 160, 158, 133, 153, 144] if k == 0 else [362, 385, 387, 263, 373, 380]
    if tracker is not None and hasattr(tracker, "eye_ratio"):
        return tracker.eye_ratio(points, ids)
    p = points[ids]
    return float((np.linalg.norm(p[1] - p[5]) + np.linalg.norm(p[2] - p[4])) / max(2 * np.linalg.norm(p[0] - p[3]), 1e-6))


def blink_profile(frames, depth):
    """감김 비율(열린 눈 대비)이 1 → depth → 1로 가는 사다리꼴. 앞뒤 2프레임씩 닫고 열린다."""
    shape = []
    for i in range(frames):
        edge = min(i + 1, frames - i)
        shape.append(1.0 - (1.0 - depth) * min(edge / 2.0, 1.0))
    return np.array(shape)


def build_user(rng, with_landmarks):
    """한 사용자의 모든 단계 입력(왼쪽·오른쪽 EAR 배열)을 미리 만든다. 같은 입력을 모든 판정기에 넣어 공정하게 잰다."""
    open_ear = rng.uniform(0.08, 0.14)
    eye_gain = np.array([1.0 + rng.normal(0, 0.03), 1.0 + rng.normal(0, 0.03)])

    def noisy(base, n):
        return np.clip(base[None, :] * (1 + rng.normal(0, 0.05, size=(n, 2))), 0.005, None)

    base_open = open_ear * eye_gain
    down_ear = float(np.clip(open_ear * rng.uniform(0.5, 0.72), 0.05, 0.09))
    user = {"open_ear": open_ear, "down_ear": down_ear}
    # 보정 처음 12프레임: 점을 바꿔 보며 4분의 1은 아래를 본다
    warm = noisy(base_open, 12)
    for i in range(12):
        if rng.random() < 0.25:
            warm[i] *= rng.uniform(0.75, 0.9)
    user["warm"] = warm
    user["open"] = noisy(base_open, 240)
    user["down"] = noisy(base_open * (down_ear / open_ear), 240)
    # yaw ±30°: 가림 쪽 눈은 눈꺼풀이 코·눈썹에 가려 EAR가 줄고, 가까운 눈은 눈 너비가 줄어 EAR가 커 보인다
    user["yaw"] = {}
    face = Face(rng, perturb=False)
    for sign in (-1, 1):
        far_k = 0 if sign < 0 else 1          # headYaw < 0이면 영상 왼쪽 눈이 먼 눈
        factor = np.ones(2)
        factor[far_k] = rng.uniform(0.55, 0.8)
        series = noisy(base_open * factor, 240)
        raw, comp = np.zeros_like(series), np.zeros_like(series)
        if with_landmarks:
            rotation = head_rotation(30.0 * sign, 0.0, 0.0)
            camera = camera_matrix(TRUE_FOCAL / WIDTH)
            translation = np.array([0.0, 0.0, 560.0]) - rotation @ face.center
            ramp_sigma = landmark_sigma(np.sign(face.base[:, 0]), 30.0 * sign, near=0.0)
            for i in range(series.shape[0]):
                # 눈꺼풀 높이는 다점 EAR로 정하고, 눈 너비는 고개를 돌리면 투영으로 자연스럽게 줄어든다
                points = project((rotation @ face.with_eyes(series[i]).T).T + translation, camera)
                points = points + rng.normal(0, 1, size=points.shape) * landmark_sigma(np.sign(face.base[:, 0]), 30.0 * sign)[:, None]
                raw[i] = [ear2(points, 0), ear2(points, 1)]
                if eye_preprocess is not None:
                    try:
                        comp[i] = eye_preprocess.yaw_compensated_ear(points, 30.0 * sign)
                    except Exception:
                        comp[i] = raw[i]
        else:
            raw, comp = series, series
        user["yaw"][sign] = {"true": series, "raw": raw, "comp": comp}
    # 깜빡임 24번: 사이 열린 눈 25~50프레임, 깜빡임 150~300ms, 가장 감긴 때 열린 눈의 8~30%
    seq, windows = [], []
    cursor = 0
    for _ in range(24):
        gap = int(rng.integers(25, 51))
        seq.append(noisy(base_open, gap))
        cursor += gap
        frames = max(3, int(round(rng.uniform(150, 300) * FPS / 1000)))
        shape = blink_profile(frames, rng.uniform(0.08, 0.30))
        seq.append(noisy(base_open, frames) * shape[:, None])
        windows.append((cursor, cursor + frames))
        cursor += frames
    seq.append(noisy(base_open, 30))
    user["blink"], user["blink_windows"] = np.vstack(seq), windows
    # 위로만 올라가는 기준(ratchet): 보정 직후 눈을 크게 뜨는 15~30프레임(열린 눈의 1.35~1.55배)
    burst = int(rng.integers(15, 31))
    wide = noisy(base_open * rng.uniform(1.35, 1.55), burst)
    user["ratchet"] = {"warm": noisy(base_open, 12), "pre": noisy(base_open, 20), "wide": wide, "after": noisy(base_open, 150), "down": noisy(base_open * (down_ear / open_ear), 120)}
    return user


def phase_context(phase, user):
    """단계마다 판정기에 줄 수 있는 추가 정보(고개 yaw, 시선 pitch, 눈별 가시성). 정보를 받지 않는 판정기는 무시한다."""
    if phase == "down":
        return {"gaze_pitch": 0.3}   # 약 17° 아래를 본다(rad, + = 아래)
    if phase in ("yaw-1", "yaw1"):
        yaw = 30.0 * int(phase[3:])
        weights = None
        if eye_preprocess is not None and hasattr(eye_preprocess, "yaw_eye_weights"):
            try:
                weights = eye_preprocess.yaw_eye_weights(yaw)
            except Exception:
                weights = None
        return {"head_yaw": yaw, **({"eye_weights": weights} if weights else {})}
    return {}


class Variant:
    """판정기 하나(클래스 + 만드는 방법 + 추가 정보 사용 여부). update(ratios, ctx)로 통일한다."""

    def __init__(self, name, factory, use_context=False, extra=None):
        self.name, self.factory, self.use_context, self.extra = name, factory, use_context, extra or {}

    def make(self, profile):
        inner = self.factory(profile)
        allowed = set(inspect.signature(inner.update).parameters)
        extra = {k: v for k, v in self.extra.items() if k in allowed}
        use_context = self.use_context

        class Wrapped:
            def update(self, ratios, ctx=None):
                kwargs = dict(extra)
                if use_context and ctx:
                    kwargs.update({k: v for k, v in ctx.items() if k in allowed})
                return inner.update(ratios, **kwargs)

        return Wrapped()


def load_head_gestures():
    """git HEAD의 backend/gestures.py(읽기 전용 git show)를 따로 불러온다. 작업 트리와 같거나 git이 없으면 None."""
    try:
        source = subprocess.run(["git", "-C", str(ROOT), "show", "HEAD:backend/gestures.py"], capture_output=True, text=True,
                                check=True, timeout=20).stdout
        current = (ROOT / "backend" / "gestures.py").read_text(encoding="utf-8-sig")
        if source.strip() == current.strip():
            return None
        module = types.ModuleType("gestures_head")
        exec(compile(source, "gestures_head.py", "exec"), module.__dict__)
        return module if hasattr(module, "EyeState") else None
    except Exception:
        return None


def eye_variants():
    """기존(HEAD) EyeState, 현재 작업 트리 EyeState(두 눈 EAR만 / 자세 정보 포함), 이름에 Eye·State가 든 다른 클래스를 모은다."""
    variants = []
    head = load_head_gestures()

    def old_factory(profile):
        if profile:
            head.EYE_CLOSING, head.EYE_CLOSED, head.EYE_REOPEN = profile["closing"], profile["closed"], profile["reopen"]
        else:
            head.EYE_CLOSING, head.EYE_CLOSED, head.EYE_REOPEN = HEAD_DEFAULTS
        return head.EyeState()

    if head is not None:
        global HEAD_DEFAULTS
        HEAD_DEFAULTS = (head.EYE_CLOSING, head.EYE_CLOSED, head.EYE_REOPEN)
        variants.append(Variant("기존 EyeState(git HEAD)", old_factory))

    def new_factory(cls):
        def make(profile):
            if not profile:
                return cls()
            try:
                return cls(closing=profile["closing"], closed=profile["closed"], reopen=profile["reopen"])
            except TypeError:
                gestures.EYE_CLOSING, gestures.EYE_CLOSED, gestures.EYE_REOPEN = profile["closing"], profile["closed"], profile["reopen"]
                return cls()
        return make

    classes = [("EyeState", gestures.EyeState)] + [(n, getattr(gestures, n)) for n in dir(gestures)
                                                  if isinstance(getattr(gestures, n), type) and n != "EyeState" and "Eye" in n and "State" in n]
    for name, cls in classes:
        suffix = "" if head is not None else "(기준)"
        variants.append(Variant(f"현재 {name}{suffix} · EAR만", new_factory(cls)))
        try:
            params = inspect.signature(cls.update).parameters
        except (TypeError, ValueError):
            params = {}
        if "head_yaw" in params or "gaze_pitch" in params:
            variants.append(Variant(f"현재 {name} · 자세 정보(click=mouth)", new_factory(cls), use_context=True, extra={"click_mode": "mouth"}))
            variants.append(Variant(f"현재 {name} · 자세 정보(click=eyes)", new_factory(cls), use_context=True, extra={"click_mode": "eyes"}))
    return variants


def threshold_profiles():
    """판정기마다 기본 문턱값(None)과, 모두 같은 문턱값으로 맞춘 비교(엄격·보통)를 잰다."""
    return [("각자 기본 설정", None),
            ("같은 문턱 0.58/0.48/0.62", {"closing": 0.58, "closed": 0.48, "reopen": 0.62}),
            ("엄격 0.75/0.60/0.80", {"closing": 0.75, "closed": 0.60, "reopen": 0.80})]


def feed(state, sequence, ctx=None):
    """판정기에 [왼쪽, 오른쪽] EAR 배열을 차례로 넣고 판정을 모은다."""
    return [state.update([float(a), float(b)], ctx) for a, b in sequence]


def rate(outputs, field):
    ready = [o for o in outputs if o.get("eyesReady", True)]
    return sum(1 for o in ready if o.get(field)) / max(len(ready), 1) * 100


def episodes(flags):
    """False → True로 바뀐 횟수."""
    count, previous = 0, False
    for flag in flags:
        count += 1 if (flag and not previous) else 0
        previous = flag
    return count


def run_session(variant, profile, user, yaw_key):
    state = variant.make(profile)
    out = {}
    feed(state, user["warm"], phase_context("warm", user))
    out["open"] = feed(state, user["open"], phase_context("open", user))
    out["down"] = feed(state, user["down"], phase_context("down", user))
    for sign in (-1, 1):
        out[f"yaw{sign}"] = feed(state, user["yaw"][sign][yaw_key], phase_context(f"yaw{sign}", user))
    blink = feed(state, user["blink"])
    out["blink"] = blink
    # 깜빡임 검출: 눈꺼풀이 가장 닫힌 구간(앞 1 ~ 뒤 2프레임)에서 closing이 한 번이라도 켜졌는지
    detected = 0
    inside = np.zeros(len(blink), dtype=bool)
    for start, end in user["blink_windows"]:
        lo, hi = max(start - 1, 0), min(end + 2, len(blink))
        inside[lo:hi] = True
        if any(blink[i].get("closing") for i in range(lo, hi)):
            detected += 1
    out["blink_detected"] = detected
    minutes = (len(blink) + sum(len(out[k]) for k in ("open", "down", "yaw-1", "yaw1"))) / FPS / 60
    false_events = episodes([bool(o.get("closing")) and not inside[i] for i, o in enumerate(blink)])
    for key in ("open", "down", "yaw-1", "yaw1"):
        false_events += episodes([bool(o.get("closing")) for o in out[key]])
    out["false_per_min"] = false_events / max(minutes, 1e-6)
    out["false_episodes"] = false_events
    # 위로만 올라가는 기준: 새 판정기에 보정 12프레임 + 평소 20프레임 뒤 눈을 크게 뜨고, 평소 눈·아래 보기가 어떻게 판정되는지
    state = variant.make(profile)
    r = user["ratchet"]
    feed(state, r["warm"])
    feed(state, r["pre"])
    feed(state, r["wide"])
    after = feed(state, r["after"])
    out["after"] = after
    out["after_down"] = feed(state, r["down"], phase_context("down", user))
    recover, streak = None, 0
    for i, o in enumerate(after):
        streak = streak + 1 if o.get("openness", 0) >= 0.85 else 0
        if streak >= 5:
            recover = i - 4
            break
    out["recover"] = recover
    return out


def bench_eye(users, rng):
    say("## 벤치마크 2 — 작은 눈 · 위로만 올라가는 기준 · 깜빡임 모의\n")
    if gestures is None or not hasattr(gestures, "EyeState"):
        say(f"- backend.gestures를 쓸 수 없어 건너뜁니다({STATUS['backend.gestures'][1] or STATUS['backend.gestures'][0]}).\n")
        return
    variants = eye_variants()
    profiles = threshold_profiles()
    cohort = [build_user(rng, with_landmarks=True) for _ in range(users)]
    config_eyes = getattr(getattr(sys.modules.get("backend.config"), "CONFIG", {}), "get", lambda *_: {})("eyes", {})
    effective = (getattr(gestures, "EYE_CLOSING", None), getattr(gestures, "EYE_CLOSED", None), getattr(gestures, "EYE_REOPEN", None))
    say(f"작은 눈 사용자 {users}명(열린 EAR 0.08~0.14, 아래 보기 0.05~0.09), 30fps, 프레임 잡음 5%. 입력은 모든 판정기에 같다. "
        "'closing' = 시선 값을 버리는 '감는 중' 판정.\n")
    say(f"- config.toml [eyes] = {config_eyes or '(없음)'} → 현재 gestures가 실제로 쓰는 문턱값 closing/closed/reopen = {effective}"
        f"{'(config 값은 문턱 순서 검사에서 걸려 안전 기본값으로 대체됨)' if config_eyes and tuple(config_eyes.get(k) for k in ('closing', 'closed', 'reopen')) != effective else ''}.")
    if any(v.name.startswith("기존") for v in variants):
        say(f"- 기존 EyeState(git HEAD)의 문턱값(config.toml 그대로) closing/closed/reopen = {HEAD_DEFAULTS}.\n")
    else:
        say("- git HEAD의 gestures.py가 작업 트리와 같거나 git을 쓸 수 없어 '기존' 열은 없다(현재 EyeState만 잰다).\n")
    original = (gestures.EYE_CLOSING, gestures.EYE_CLOSED, gestures.EYE_REOPEN)
    false_rows, blink_rows, ratchet_rows, yaw_rows = [], [], [], []
    try:
        for profile_label, profile in profiles:
            for variant in variants:
                try:
                    runs = [run_session(variant, profile, u, "raw") for u in cohort]
                except Exception as error:
                    false_rows.append([f"{variant.name} · {profile_label}", f"오류({type(error).__name__}: {error})", "-", "-", "-", "-"])
                    continue
                label = f"{variant.name} · {profile_label}"
                m = lambda key: np.mean([rate(r[key], "closing") for r in runs])
                yaw_closing = (np.mean([rate(r["yaw-1"], "closing") for r in runs]) + np.mean([rate(r["yaw1"], "closing") for r in runs])) / 2
                yaw_closed = (np.mean([rate(r["yaw-1"], "closed") for r in runs]) + np.mean([rate(r["yaw1"], "closed") for r in runs])) / 2
                closed_rest = np.mean([rate(r["open"], "closed") for r in runs] + [rate(r["down"], "closed") for r in runs])
                false_rows.append([label, fnum(m("open"), 2), fnum(m("down"), 2), fnum(yaw_closing, 2), fnum(yaw_closed, 2), fnum(closed_rest, 2)])
                recall = np.mean([r["blink_detected"] / len(u["blink_windows"]) for r, u in zip(runs, cohort)]) * 100
                total_false = sum(r["false_episodes"] for r in runs)
                true_events = sum(r["blink_detected"] for r in runs)
                blink_rows.append([label, fnum(recall), fnum(np.mean([r["false_per_min"] for r in runs]), 2),
                                   fnum(total_false / max(total_false + true_events, 1) * 100)])
                recovered = [r["recover"] for r in runs if r["recover"] is not None]
                ratchet_rows.append([label, fnum(m("after"), 2), fnum(m("after_down"), 2),
                                     fnum(np.mean([np.mean([o.get("openness", 0) for o in r["after"]]) for r in runs]), 2),
                                     fnum((1 - len(recovered) / len(runs)) * 100), fnum(float(np.median(recovered)), 0) if recovered else "회복 없음"])
        # yaw 보정(eye_preprocess): 현재 판정기를 기본 설정으로 두고 보정 없는 EAR와 보정한 EAR를 비교
        if eye_preprocess is not None and hasattr(eye_preprocess, "yaw_compensated_ear"):
            for variant in variants[-3:] if len(variants) >= 3 else variants:
                raw_runs = [run_session(variant, None, u, "raw") for u in cohort]
                comp_runs = [run_session(variant, None, u, "comp") for u in cohort]
                both = lambda runs, field: (np.mean([rate(r["yaw-1"], field) for r in runs]) + np.mean([rate(r["yaw1"], field) for r in runs])) / 2
                yaw_rows.append([variant.name, fnum(both(raw_runs, "closing"), 2), fnum(both(comp_runs, "closing"), 2),
                                 fnum(both(raw_runs, "closed"), 2), fnum(both(comp_runs, "closed"), 2)])
    finally:
        gestures.EYE_CLOSING, gestures.EYE_CLOSED, gestures.EYE_REOPEN = original
    say("### 열린 눈 오탐: 열린 눈을 '감는 중'으로 본 프레임 비율(%) — 작을수록 좋음\n")
    say(table(["판정기 · 문턱값", "평소 뜬 눈 closing", "아래 보기 closing", "yaw ±30° closing", "yaw ±30° closed", "평소·아래 closed"], false_rows) + "\n")
    say("### 진짜 깜빡임 검출\n")
    say(table(["판정기 · 문턱값", "깜빡임 검출률(%)", "오검출 감음 횟수(분당)", "오검출 비율(%, 감음 사건 중)"], blink_rows) + "\n")
    say("- 깜빡임 24번(150~300ms, 가장 감긴 때 열린 눈의 8~30%) × 사용자. 검출 = 깜빡임 구간 앞 1~뒤 2프레임 안에 closing이 한 번이라도 켜짐. "
        "click=mouth는 깜빡임이 시작될 때만 closing, click=eyes는 문턱값만 넘으면 closing.\n")
    say("### 위로만 올라가는 기준(ratchet): 보정 직후 눈을 크게 뜬 뒤 — 15~30프레임, 열린 눈의 1.35~1.55배\n")
    say(table(["판정기 · 문턱값", "광각 직후 평소 눈 closing(%)", "광각 직후 아래 보기 closing(%)", "광각 직후 평균 openness", "회복 못 함(%)", "회복 프레임 중앙값"], ratchet_rows) + "\n")
    say("- 회복 = openness가 0.85 이상으로 5프레임 연속 돌아옴(평소 눈이 새 기준으로 다시 배워짐). 기준 80분위가 광각 값으로 올라가면 "
        "평소 눈이 학습 대역 밖으로 떨어져 더는 배우지 못할 수 있다(기존 EyeState는 0.84~1.6배만 배운다).\n")
    if yaw_rows:
        say("### yaw ±30° 랜드마크 기반 EAR 보정(eye_preprocess.yaw_compensated_ear), 각자 기본 설정\n")
        say(table(["판정기", "보정 없음 closing(%)", "보정 closing(%)", "보정 없음 closed(%)", "보정 closed(%)"], yaw_rows) + "\n")
    elif eye_preprocess is None:
        say(f"- backend.eye_preprocess {STATUS['backend.eye_preprocess'][0]}: yaw 보정 비교는 건너뜁니다.\n")
    if small_eye is not None:
        say(f"- backend.small_eye 감지됨: 공개 이름 {', '.join(n for n in dir(small_eye) if not n.startswith('_'))[:200]}\n")
    else:
        say("- backend.small_eye는 없다(작은 눈 대응은 EyeState `small_eye_ear`와 extension/small_eye.js가 맡는다).\n")


def bench_preprocess(rng):
    say("## eye_preprocess 도우미 성능·품질\n")
    if eye_preprocess is None:
        say(f"- backend/eye_preprocess.py {STATUS['backend.eye_preprocess'][0]}"
            f"{' — ' + STATUS['backend.eye_preprocess'][1] if STATUS['backend.eye_preprocess'][1] else ''}. 이 부분을 건너뜁니다.\n")
        return
    face = Face(rng, perturb=False)
    camera = camera_matrix(TRUE_FOCAL / WIDTH)

    def landmarks(ears, yaw=0.0, sigma=0.0, closed_noise=True):
        rotation = head_rotation(yaw, 0.0, 0.0)
        translation = np.array([0.0, 0.0, 560.0]) - rotation @ face.center
        pts = project((rotation @ face.with_eyes(ears).T).T + translation, camera)
        return pts + rng.normal(0, sigma, size=pts.shape) if sigma else pts

    # 1) 호출 시간(µs)
    frame = landmarks([0.11, 0.11], yaw=20.0, sigma=0.5)
    calls = [("tracker.eye_ratio ×2(기준)", (lambda: (ear2(frame, 0), ear2(frame, 1)))),
             ("multi_point_ear ×2", lambda: (eye_preprocess.multi_point_ear(frame, "left"), eye_preprocess.multi_point_ear(frame, "right"))),
             ("lid_to_iris_ratio", lambda: eye_preprocess.lid_to_iris_ratio(frame)),
             ("yaw_eye_weights", lambda: eye_preprocess.yaw_eye_weights(20.0)),
             ("yaw_compensated_ear", lambda: eye_preprocess.yaw_compensated_ear(frame, 20.0)),
             ("eye_quality_metrics(전체)", lambda: eye_preprocess.eye_quality_metrics(frame, 20.0, 5.0))]
    rows = []
    for name, fn in calls:
        try:
            for _ in range(20):
                fn()
            n = 1500
            started = time.perf_counter()
            for _ in range(n):
                fn()
            rows.append([name, fnum((time.perf_counter() - started) / n * 1e6, 1)])
        except Exception as error:
            rows.append([name, f"오류({type(error).__name__})"])
    say("### 호출당 걸리는 시간\n")
    say(table(["함수", "µs/호출"], rows) + "\n")
    # 2) EAR 안정성: 같은 열린 눈에 랜드마크 잡음을 줬을 때 EAR의 상대 떨림
    stats = {"raw": [], "multi": [], "comp": []}
    for _ in range(400):
        pts = landmarks([0.10, 0.10], yaw=0.0, sigma=0.6)
        stats["raw"].append(np.mean([ear2(pts, 0), ear2(pts, 1)]))
        stats["multi"].append(np.mean([eye_preprocess.multi_point_ear(pts, "left"), eye_preprocess.multi_point_ear(pts, "right")]))
    cv = lambda v: float(np.std(v) / max(np.mean(v), 1e-9) * 100)
    say("### 작은 눈(EAR 0.10) 정면, 랜드마크 잡음 0.6px — EAR 상대 떨림(%)\n")
    say(table(["방식", "평균 EAR", "상대 떨림(%)"], [["기존 2쌍 EAR", fnum(np.mean(stats["raw"]), 3), fnum(cv(stats["raw"]), 1)],
                                              ["다점(3쌍) EAR", fnum(np.mean(stats["multi"]), 3), fnum(cv(stats["multi"]), 1)]]) + "\n")
    # 3) yaw ±30°: 가림 쪽 눈 EAR 편향과 종합 품질
    rows = []
    for label, ears, yaw in (("정면 · 작은 눈 열림(0.10)", [0.10, 0.10], 0.0), ("정면 · 아래 보기(0.07)", [0.07, 0.07], 0.0),
                             ("yaw +30° · 열림(0.10)", [0.10, 0.10], 30.0), ("yaw −30° · 열림(0.10)", [0.10, 0.10], -30.0), ("정면 · 거의 감음(0.03)", [0.03, 0.03], 0.0)):
        raw, comp, multi, quality = [], [], [], []
        for _ in range(200):
            pts = landmarks(ears, yaw=yaw, sigma=0.6)
            raw.append(np.mean([ear2(pts, 0), ear2(pts, 1)]))
            comp.append(float(np.mean(eye_preprocess.yaw_compensated_ear(pts, yaw))))
            multi.append(float(np.mean([eye_preprocess.multi_point_ear(pts, "left"), eye_preprocess.multi_point_ear(pts, "right")])))
            try:
                quality.append(eye_preprocess.eye_quality_metrics(pts, yaw, 0.0)["eyeQuality"])
            except Exception:
                pass
        truth = ears[0] * 1.0
        rows.append([label, fnum(truth, 3), fnum(np.mean(raw), 3), fnum(np.mean(multi), 3), fnum(np.mean(comp), 3), fnum(np.mean(quality), 2) if quality else "-"])
    say("### 자세·눈 크기별 EAR와 종합 품질(참 EAR = 다점 기준 입력값)\n")
    say(table(["장면", "입력 EAR", "기존 2쌍 EAR", "다점 EAR", "yaw 보정 EAR", "eyeQuality(0~1)"], rows) + "\n")
    say("- 작은 눈이 정면에서 열려 있을 때 eyeQuality가 깎이지 않는지(작은 눈 패널티 없음), yaw가 클수록 가림 쪽 눈 가중치가 내려가는지 본다.\n")


# ─────────────────────────── 진입점 ───────────────────────────
def main(argv=None):
    parser = argparse.ArgumentParser(description="백엔드 머리 자세·눈 판정 벤치마크")
    parser.add_argument("--trials", type=int, default=40, help="자세 묶음마다 가상 얼굴 수(기본 40)")
    parser.add_argument("--users", type=int, default=40, help="작은 눈 사용자 수(기본 40)")
    args = parser.parse_args(argv)
    say("# 백엔드 머리 자세·눈 판정 벤치마크\n")
    say("## 모듈 감지\n")
    say(table(["모듈", "상태", "역할", "메모"], [[n, STATUS[n][0], STATUS[n][2], STATUS[n][1] or "-"] for n, _ in MODULES]) + "\n")
    if "backend.intrinsics" in MOD and not hasattr(intrinsics, "estimate_camera_matrix"):
        say("- backend.intrinsics에 estimate_camera_matrix가 없어 새 초점거리 가정은 0.82×로 둔다.\n")
    started = time.time()
    # 부분마다 독립: 한 부분이 실패해도 나머지를 돌리고 종료 코드는 0
    for title, fn in (("벤치마크 1", lambda: bench_pose(max(1, args.trials), np.random.default_rng(42))),
                      ("벤치마크 2", lambda: bench_eye(max(1, args.users), np.random.default_rng(4242))),
                      ("eye_preprocess", lambda: bench_preprocess(np.random.default_rng(777)))):
        try:
            fn()
        except Exception:
            say(f"- {title} 중 예기치 않은 오류로 건너뜁니다:\n```\n{traceback.format_exc().rstrip()}\n```\n")
    say(f"(총 {time.time() - started:.1f}초) 오차의 종류와 크기는 가정이다. 방식 사이 차이를 보고, 실제 효과는 실제 카메라 기록으로 확인한다.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
