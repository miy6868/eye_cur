"""머리 자세(PnP) 추정. 얼굴 점 6개(눈·코)만으로 풀던 방식을 12개 점의 강건한 풀이로 넓힌다.

- 6점 모드: tracker.face_warp와 같은 EPnP → 반복(ITERATIVE) 풀이. 점 6개만 채워진 입력(테스트 등)에서 쓴다.
- 12점 모드: 눈 구석 4 + 코 2 + 콧대·코끝·이마·관자 6개. EPnP로 처음 값을 구한 뒤 직접 짠
  Huber/IRLS + Levenberg-Marquardt로 다듬는다. 고개를 많이 돌리면 멀리 있는(가려진) 쪽 점의 가중치를 낮춘다.
- PoseSmoother: rvec·tvec을 적응형 One-Euro 필터로 매끄럽게 한다(순수 NumPy).
- PersonalFaceModel: 정면에서 안정적인 프레임마다 사용자의 눈-코 비율을 천천히 배운다(공식 비율 ±15% 안, 눈 바깥 너비는 고정).

좌표 규약은 ETH-XGaze와 같다: +x 오른쪽, +y 아래, +z 머리 뒤쪽(카메라에서 멀어지는 쪽). 단위는 mm.
순수 NumPy + OpenCV만 쓴다.
"""
import math

import cv2
import numpy as np

# ETH-XGaze face_model.txt rows [20, 23, 26, 29, 15, 19] (mm). 눈 구석 4개 + 코 구석 2개.
# backend/tracker.py의 FACE_3D와 값이 같아야 한다(tests/test_head_pose.py가 비교한다).
FACE_3D_6 = np.array([
    [-46.509499, -38.327095, 36.416004], [-17.760721, -32.585197, 29.076157],
    [18.043911, -30.956823, 29.062967], [44.737587, -34.107872, 36.732437],
    [-10.611665, 12.958349, 21.622765], [11.289630, 13.864244, 21.837900],
], dtype=np.float64)
FACE_IDS_6 = [33, 133, 362, 263, 98, 327]

# 6점 뒤에 붙는 단단한 두개골·얼굴 기준점(콧대 168·6, 코끝 1, 이마 10, 양쪽 관자 234·454).
# 표정으로 거의 움직이지 않는 점만 골랐다. 앞 6개 순서는 절대 바꾸지 않는다.
# 코끝은 코 구석보다 앞(z 작음), 이마는 눈보다 위(y 더 음수), 관자는 눈 구석보다 훨씬 뒤(z 80~90)에 있다.
_EXTRA_3D = np.array([
    [0.0, -37.0, 23.5],     # 168 콧대 윗부분(미간 아래)
    [0.0, -29.5, 19.5],     # 6 콧등
    [0.0, 8.5, 5.5],        # 1 코끝
    [0.0, -80.0, 32.0],     # 10 이마 가운데
    [-73.0, -4.0, 85.0],    # 234 사용자 오른쪽(영상 왼쪽) 관자·광대
    [73.0, -4.0, 85.0],     # 454 사용자 왼쪽(영상 오른쪽) 관자·광대
], dtype=np.float64)
FACE_3D_EXT = np.vstack([FACE_3D_6, _EXTRA_3D])
FACE_IDS_EXT = FACE_IDS_6 + [168, 6, 1, 10, 234, 454]

# 두 눈 구석 중점에서 안구 회전 중심까지 머리 안쪽(+z)으로 들어간 거리(mm)
EYE_DEPTH_OFFSET_MM = 12.0

NORMALIZED_DISTANCE = 600.0
NORMALIZED_CAMERA = np.array([[960, 0, 112], [0, 960, 112], [0, 0, 1.]])

# 품질 게이트: 이 값을 넘으면 얼굴이 아니거나 자세가 말이 안 되는 것으로 보고 ValueError
MIN_EYE_SPAN_PX = 25.0
MIN_DISTANCE_MM = 100.0
MAX_ERROR_RATIO = 0.18

# 12점 모드에서 점마다 기본 신뢰도. 이마·관자는 피부·윤곽 점이라 눈 구석·코보다 낮게 본다
_BASE_WEIGHTS = np.array([1, 1, 1, 1, 1, 1, 1.0, 1.0, 1.0, 0.7, 0.6, 0.6])
# 고개를 돌렸을 때 멀리 있는 쪽 점이 최대로 깎이는 비율(눈 구석 바깥/안쪽, 관자)
_FAR_CUT = np.array([0.75, 0.85, 0.85, 0.75, 0, 0, 0, 0, 0, 0, 0.9, 0.9])
_FAR_SIDE = np.sign(FACE_3D_EXT[:, 0])
YAW_FULL_VIEW_DEG = 15.0   # 이 각도까지는 가중치를 깎지 않는다
YAW_FAR_RAMP_DEG = 20.0    # 이 각도만큼 더 돌리면 최대로 깎인다


def _smoothstep(x):
    x = min(max(float(x), 0.0), 1.0)
    return x * x * (3 - 2 * x)


def head_angles(rotation):
    """회전 행렬 → (yaw, pitch, roll) 도. tracker.face_warp와 같은 부호 규약.
    roll: 사용자 기준 오른쪽으로 기울이면 -, pitch: + = 아래로 숙임, yaw는 얼굴이 향한 방향의 좌우 각도."""
    head_x = rotation[:, 0]
    face_dir = -rotation[:, 2]
    roll = math.degrees(math.atan2(head_x[1], head_x[0]))
    pitch = math.degrees(math.atan2(face_dir[1], -face_dir[2]))
    yaw = math.degrees(math.atan2(face_dir[0], -face_dir[2]))
    return yaw, pitch, roll


def extended_available(points):
    """확장 점(콧대·코끝·이마·관자)이 실제로 채워진 468/478점 배열인지. 6점만 채운 배열이면 False"""
    points = np.asarray(points)
    if points.ndim != 2 or points.shape[1] < 2 or len(points) <= max(FACE_IDS_EXT):
        return False
    extra = points[FACE_IDS_EXT[6:], :2].astype(np.float64)
    if not np.isfinite(extra).all() or not np.all(np.linalg.norm(extra, axis=1) > 1e-3):
        return False
    # 모든 점이 한 자리로 몰려 있으면 채워진 값이 아니다
    return bool(np.ptp(extra, axis=0).max() > 1e-3)


def visibility_weights(yaw_deg, count=12):
    """점별 가중치(0~1). |yaw|가 15도를 넘으면 반대쪽(멀리 있는) 눈 구석·관자를 부드럽게 줄인다.
    멀리 있는 쪽은 코에 가려지거나 윤곽이 미끄러져서 MediaPipe 점이 흔들린다."""
    weights = _BASE_WEIGHTS[:count].copy()
    ramp = _smoothstep((abs(yaw_deg) - YAW_FULL_VIEW_DEG) / YAW_FAR_RAMP_DEG)
    if ramp > 0 and yaw_deg != 0:
        # headYaw < 0이면 모델 x < 0쪽이 멀어진다(head_angles 규약)
        far = (_FAR_SIDE[:count] == np.sign(yaw_deg))
        weights[far] *= 1 - _FAR_CUT[:count][far] * ramp
    return weights


def pose_quality(error, eye_span, yaw_deg, pitch_deg):
    """자세 품질 0~1. 눈 너비 대비 재투영 오차가 작고 각도가 정면에 가까울수록 1."""
    normalized = error / max(eye_span, 1e-6)
    by_error = math.exp(-(normalized / 0.03) ** 2)
    by_yaw = 1 - 0.4 * _smoothstep((abs(yaw_deg) - 25) / 45)
    by_pitch = 1 - 0.3 * _smoothstep((abs(pitch_deg) - 25) / 40)
    return float(min(max(by_error * by_yaw * by_pitch, 0.0), 1.0))


class PoseSmoother:
    """rvec·tvec 적응형 One-Euro 필터. 가만히 볼 때의 점 떨림은 강하게 누르고, 빠르게 고개를 돌리면 차단 주파수가
    올라가 거의 지연 없이 따라간다. 회전 3성분·이동 3성분을 각각 한 벡터로 묶어 속도를 재서 방향이 틀어지지 않는다."""

    def __init__(self, rot_min_cutoff=0.8, rot_beta=5.0, trans_min_cutoff=1.0, trans_beta=0.02,
                 derivative_cutoff=1.0, max_gap_s=1.0, default_dt=1 / 30):
        self.rot_min_cutoff = rot_min_cutoff
        self.rot_beta = rot_beta
        self.trans_min_cutoff = trans_min_cutoff
        self.trans_beta = trans_beta
        self.derivative_cutoff = derivative_cutoff
        self.max_gap_s = max_gap_s      # 이보다 오래 비면 옛 상태를 버리고 새로 시작
        self.default_dt = default_dt
        self.reset()

    def reset(self):
        self.rvec = None
        self.tvec = None
        self.d_rvec = np.zeros(3)
        self.d_tvec = np.zeros(3)
        self.stamp_ms = None

    @staticmethod
    def _alpha(cutoff, dt):
        tau = 1.0 / (2 * math.pi * max(cutoff, 1e-6))
        return 1.0 / (1.0 + tau / dt)

    @staticmethod
    def _nearest_rotation_vector(rvec, reference):
        """같은 회전을 나타내는 두 표현(r, r·(1 - 2π/|r|)) 중 이전 값에 가까운 쪽을 고른다. π 근처의 부호 뒤집힘 방지"""
        angle = np.linalg.norm(rvec)
        if angle < 1e-9:
            return rvec
        other = rvec * (1 - 2 * math.pi / angle)
        return other if np.linalg.norm(other - reference) < np.linalg.norm(rvec - reference) else rvec

    def _step_size(self, stamp_ms):
        """이번 프레임의 dt(초). 시각이 없거나 거꾸로 가면 기본값, 너무 짧거나 길면 한도 안으로 자른다."""
        if stamp_ms is None or self.stamp_ms is None:
            return self.default_dt
        dt = (stamp_ms - self.stamp_ms) / 1000.0
        if not np.isfinite(dt) or dt <= 0:
            return self.default_dt
        return min(max(dt, 1 / 240), 0.2)

    def _filter(self, value, previous, d_previous, dt, min_cutoff, beta):
        d_alpha = self._alpha(self.derivative_cutoff, dt)
        derivative = d_alpha * (value - previous) / dt + (1 - d_alpha) * d_previous
        alpha = self._alpha(min_cutoff + beta * np.linalg.norm(derivative), dt)
        return alpha * value + (1 - alpha) * previous, derivative

    def update(self, rvec, tvec, stamp_ms=None):
        rvec = np.asarray(rvec, dtype=np.float64).reshape(3)
        tvec = np.asarray(tvec, dtype=np.float64).reshape(3)
        gap = None if stamp_ms is None or self.stamp_ms is None else (stamp_ms - self.stamp_ms) / 1000.0
        if self.rvec is None or (gap is not None and gap > self.max_gap_s):
            self.rvec, self.tvec = rvec.copy(), tvec.copy()
            self.d_rvec, self.d_tvec = np.zeros(3), np.zeros(3)
            self.stamp_ms = stamp_ms
            return rvec.copy(), tvec.copy()
        dt = self._step_size(stamp_ms)
        rvec = self._nearest_rotation_vector(rvec, self.rvec)
        self.rvec, self.d_rvec = self._filter(rvec, self.rvec, self.d_rvec, dt, self.rot_min_cutoff, self.rot_beta)
        self.tvec, self.d_tvec = self._filter(tvec, self.tvec, self.d_tvec, dt, self.trans_min_cutoff, self.trans_beta)
        self.stamp_ms = stamp_ms
        return self.rvec.copy(), self.tvec.copy()


class PersonalFaceModel:
    """사용자 얼굴에 맞게 천천히 바뀌는 3D 템플릿. 공식 ETH-XGaze 비율에서 시작해, 정면에 가깝고 오차가 작은 프레임마다
    안쪽 눈 구석·코 점의 (x, y)를 EMA로 옮긴다.

    - 눈 바깥 구석 두 점(0, 3번 행)은 고정: 두 눈 사이 크기가 그대로라 headDistance 눈금이 유지된다.
    - 바뀌는 점은 공식 위치의 ±15% 안으로 제한한다(바깥 눈 구석 높이·얼굴 가운데선 기준).
    - z는 건드리지 않는다: 정면 영상으로는 깊이를 알 수 없다.
    """

    MAX_YAW_DEG = 12.0
    MAX_PITCH_DEG = 15.0
    MAX_ERROR_RATIO = 0.04      # 재투영 오차 / 눈 너비
    MAX_DEVIATION = 0.15
    ADAPTABLE = (1, 2, 4, 5, 6, 7, 8, 9)   # 안쪽 눈 구석, 코 구석, 콧대·코끝·이마
    CENTER_LINE = (6, 7, 8, 9)             # 얼굴 가운데선 점: x는 0으로 고정

    def __init__(self, alpha=0.05):
        self.alpha = alpha
        self.canonical = FACE_3D_EXT.copy()
        # 편차의 기준: 얼굴 가운데선(x=0), 바깥 눈 구석 두 점의 평균 높이
        self.reference = np.array([0.0, (self.canonical[0, 1] + self.canonical[3, 1]) / 2])
        self.reset()

    def reset(self):
        self.points = self.canonical.copy()
        self.updates = 0

    def template(self, extended=False):
        return (self.points if extended else self.points[:6]).copy()

    def update(self, points, camera, distortion, rvec, tvec, yaw_deg, pitch_deg, reproj_error, eye_span,
               extended=False):
        """정면에 가깝고 오차가 작은 프레임이면 템플릿을 한 걸음 옮기고 True. 아니면 아무것도 안 하고 False.
        points: 이미지 점(px), 템플릿 행 순서(6 또는 12개)."""
        count = 12 if extended else 6
        image = np.asarray(points, dtype=np.float64).reshape(-1, 2)
        if len(image) != count or not np.isfinite(image).all():
            return False
        if not (np.isfinite([yaw_deg, pitch_deg, reproj_error, eye_span]).all()
                and abs(yaw_deg) < self.MAX_YAW_DEG and abs(pitch_deg) < self.MAX_PITCH_DEG
                and eye_span >= MIN_EYE_SPAN_PX and reproj_error <= self.MAX_ERROR_RATIO * eye_span):
            return False
        rvec = np.asarray(rvec, dtype=np.float64).reshape(3)
        tvec = np.asarray(tvec, dtype=np.float64).reshape(3)
        if not (np.isfinite(rvec).all() and np.isfinite(tvec).all()):
            return False
        image = undistort_points(image, camera, distortion)
        rotation = cv2.Rodrigues(rvec)[0]
        rows = [i for i in self.ADAPTABLE if i < count]
        # 찍힌 점의 시선(광선)이 템플릿 점의 z 평면과 만나는 곳 = 지금 자세에서 그 점이 있어야 할 (x, y)
        rays = np.column_stack([(image[rows, 0] - camera[0, 2]) / camera[0, 0],
                                (image[rows, 1] - camera[1, 2]) / camera[1, 1], np.ones(len(rows))])
        depth = rotation[:, 2] @ rays.T
        if np.any(depth < 0.5):
            return False
        lam = (self.points[rows, 2] + rotation[:, 2] @ tvec) / depth
        target = ((lam[:, None] * rays - tvec) @ rotation)[:, :2]
        current = self.points[rows, :2]
        updated = current + self.alpha * (target - current)
        for k, row in enumerate(rows):
            if row in self.CENTER_LINE:
                updated[k, 0] = 0.0
        canonical = self.canonical[rows, :2] - self.reference
        low = np.minimum(canonical * (1 - self.MAX_DEVIATION), canonical * (1 + self.MAX_DEVIATION))
        high = np.maximum(canonical * (1 - self.MAX_DEVIATION), canonical * (1 + self.MAX_DEVIATION))
        updated = np.clip(updated - self.reference, low, high) + self.reference
        if not np.isfinite(updated).all():
            return False
        self.points[rows, :2] = updated
        self.updates += 1
        return True


class HeadPoseEstimator:
    """PoseSmoother와 PersonalFaceModel을 묶은 프레임 간 상태. 한 사람의 얼굴 추적마다 하나씩 쓴다."""

    def __init__(self, smooth=True, adapt=True, smoother=None, model=None):
        self.smooth = smooth
        self.adapt = adapt
        self.smoother = smoother or PoseSmoother()
        self.model = model or PersonalFaceModel()

    def solve(self, points, camera, distortion, stamp_ms=None):
        return solve_head_pose(points, camera, distortion, self, stamp_ms)

    def reset_tracking(self):
        """얼굴을 잠깐 놓쳤을 때: 필터 상태만 버리고 배운 얼굴 모양은 둔다."""
        self.smoother.reset()

    def reset(self):
        """사람이 바뀌었을 때: 필터와 배운 얼굴 모양을 모두 처음으로."""
        self.smoother.reset()
        self.model.reset()


def undistort_points(image_points, camera, distortion):
    """왜곡 계수가 있으면 점을 펴서 핀홀 좌표로 돌려준다(0이거나 없으면 그대로)."""
    image_points = np.asarray(image_points, dtype=np.float64).reshape(-1, 2)
    if distortion is None or not np.any(np.asarray(distortion)):
        return image_points
    flat = cv2.undistortPoints(image_points.reshape(-1, 1, 2), camera, np.asarray(distortion, dtype=np.float64),
                               P=camera)
    return flat.reshape(-1, 2)


def _project(model, rotation, tvec, camera):
    camera_points = model @ rotation.T + tvec
    return camera_points, np.column_stack([
        camera[0, 0] * camera_points[:, 0] / camera_points[:, 2] + camera[0, 2],
        camera[1, 1] * camera_points[:, 1] / camera_points[:, 2] + camera[1, 2]])


def _skew(vectors):
    zero = np.zeros(len(vectors))
    x, y, z = vectors[:, 0], vectors[:, 1], vectors[:, 2]
    return np.stack([np.stack([zero, -z, y], 1), np.stack([z, zero, -x], 1), np.stack([-y, x, zero], 1)], 1)


def huber_loss(residuals, weights, delta):
    """점별 가중 Huber 손실의 합. residuals: (N, 2) px"""
    error = np.linalg.norm(residuals, axis=1)
    rho = np.where(error <= delta, 0.5 * error ** 2, delta * (error - 0.5 * delta))
    return float(np.sum(weights * rho))


def refine_pose_irls(model, image_points, camera, rvec, tvec, weights, delta, max_iterations=10):
    """Huber 손실 + 점별 가중치로 (rvec, tvec)을 다듬는다: IRLS로 만든 가우스-뉴턴 단계에 LM 감쇠를 걸고,
    손실이 줄 때만 받아들이므로 처음 값보다 나빠지지 않는다. 회전은 R ← exp(δω)·R로 갱신한다.
    돌려주는 값: (rvec, tvec, 정보 {loss0, loss, iterations})"""
    rotation = cv2.Rodrigues(np.asarray(rvec, dtype=np.float64).reshape(3))[0]
    tvec = np.asarray(tvec, dtype=np.float64).reshape(3).copy()
    fx, fy = camera[0, 0], camera[1, 1]

    def evaluate(rot, trans):
        camera_points, projected = _project(model, rot, trans, camera)
        return camera_points, projected - image_points

    camera_points, residuals = evaluate(rotation, tvec)
    loss = loss0 = huber_loss(residuals, weights, delta)
    damping = 1e-3
    iterations = 0
    for _ in range(max_iterations):
        error = np.linalg.norm(residuals, axis=1)
        omega = weights * np.minimum(1.0, delta / np.maximum(error, 1e-12))
        rotated = camera_points - tvec
        z = camera_points[:, 2]
        projection = np.zeros((len(model), 2, 3))
        projection[:, 0, 0] = fx / z
        projection[:, 0, 2] = -fx * camera_points[:, 0] / z ** 2
        projection[:, 1, 1] = fy / z
        projection[:, 1, 2] = -fy * camera_points[:, 1] / z ** 2
        jacobian = np.concatenate([projection @ -_skew(rotated), projection], axis=2)
        hessian = np.einsum("n,nij,nik->jk", omega, jacobian, jacobian)
        gradient = np.einsum("n,nij,ni->j", omega, jacobian, residuals)
        moved = False
        for _ in range(12):
            damped = hessian + damping * np.diag(np.maximum(np.diag(hessian), 1e-9))
            try:
                step = -np.linalg.solve(damped, gradient)
            except np.linalg.LinAlgError:
                damping *= 10
                continue
            trial_rotation = cv2.Rodrigues(step[:3])[0] @ rotation
            trial_tvec = tvec + step[3:]
            trial_points, trial_residuals = evaluate(trial_rotation, trial_tvec)
            if trial_points[:, 2].min() > 1e-6:
                trial_loss = huber_loss(trial_residuals, weights, delta)
                if trial_loss < loss:
                    moved = True
                    break
            damping *= 4
        if not moved:
            break
        iterations += 1
        small = np.linalg.norm(step[:3]) < 1e-7 and np.linalg.norm(step[3:]) < 1e-5
        rotation, tvec, camera_points, residuals = trial_rotation, trial_tvec, trial_points, trial_residuals
        converged = loss - trial_loss <= 1e-10 * max(loss, 1.0)
        loss = trial_loss
        damping = max(damping / 3, 1e-9)
        if small or converged:
            break
    return (cv2.Rodrigues(rotation)[0].reshape(3), tvec,
            {"loss0": loss0, "loss": loss, "iterations": iterations})


def _epnp_candidates(model, image_points, camera):
    """처음 후보들: 12점 EPnP, 12점 EPnP→ITERATIVE, 핵심 6점 EPnP→ITERATIVE. 카메라 앞(z>0)인 것만."""
    zero = np.zeros(5)
    candidates = []

    def add(rvec, tvec):
        rvec, tvec = np.asarray(rvec, dtype=np.float64).reshape(3), np.asarray(tvec, dtype=np.float64).reshape(3)
        if np.isfinite(rvec).all() and np.isfinite(tvec).all() and tvec[2] > 0:
            candidates.append((rvec, tvec))

    for count in (len(model), 6):
        try:
            ok, rvec, tvec = cv2.solvePnP(model[:count], image_points[:count], camera, zero, flags=cv2.SOLVEPNP_EPNP)
        except cv2.error:
            continue
        if not ok:
            continue
        add(rvec, tvec)
        try:
            ok, rvec2, tvec2 = cv2.solvePnP(model[:count], image_points[:count], camera, zero, rvec, tvec, True,
                                            flags=cv2.SOLVEPNP_ITERATIVE)
        except cv2.error:
            continue
        if ok:
            add(rvec2, tvec2)
    return candidates


def _fit_extended(model, image_points, camera):
    """12점 모드: 후보 중 손실이 가장 낮은 것에서 시작해, 방향에 따라 가중치를 바꿔 가며 두 번 다듬는다."""
    span = np.linalg.norm(image_points[0] - image_points[3])
    delta = max(1.5, 0.02 * span)
    base = _BASE_WEIGHTS[:len(model)]
    best = None
    for rvec, tvec in _epnp_candidates(model, image_points, camera):
        rotation = cv2.Rodrigues(rvec)[0]
        loss = huber_loss(_project(model, rotation, tvec, camera)[1] - image_points, base, delta)
        if best is None or loss < best[0]:
            best = (loss, rvec, tvec)
    if best is None:
        raise ValueError("Face pose unavailable")
    _, rvec, tvec = best
    for _ in range(2):
        yaw = head_angles(cv2.Rodrigues(rvec)[0])[0]
        weights = visibility_weights(yaw, len(model))
        rvec, tvec, info = refine_pose_irls(model, image_points, camera, rvec, tvec, weights, delta)
    yaw = head_angles(cv2.Rodrigues(rvec)[0])[0]
    weights = visibility_weights(yaw, len(model))
    info["delta"] = delta
    return rvec, tvec, weights, info


def _fit_core(model, image_points, camera):
    """6점 모드: tracker.face_warp와 같은 EPnP → ITERATIVE"""
    zero = np.zeros(5)
    try:
        ok, rvec, tvec = cv2.solvePnP(model, image_points, camera, zero, flags=cv2.SOLVEPNP_EPNP)
        if ok:
            ok, rvec, tvec = cv2.solvePnP(model, image_points, camera, zero, rvec, tvec, True,
                                          flags=cv2.SOLVEPNP_ITERATIVE)
    except cv2.error:
        ok = False
    if not ok:
        raise ValueError("Face pose unavailable")
    return rvec.reshape(3), tvec.reshape(3), np.ones(len(model)), {"iterations": 0}


def _solve(points, camera, distortion, model, extended):
    """한 모드로 자세를 풀고 품질 게이트까지 확인한다. 돌려주는 값은 dict."""
    count = 12 if extended else 6
    ids = FACE_IDS_EXT if extended else FACE_IDS_6
    raw = np.asarray(points)[ids, :2].astype(np.float64)
    if not np.isfinite(raw).all():
        raise ValueError("Face landmarks are not finite")
    image = undistort_points(raw, camera, distortion)
    eye_span = float(np.linalg.norm(image[0] - image[3]))
    if eye_span < MIN_EYE_SPAN_PX:
        raise ValueError("Face is too small")
    rvec, tvec, weights, info = (_fit_extended if extended else _fit_core)(model[:count], image, camera)
    rotation = cv2.Rodrigues(rvec)[0]
    face_camera = model[:6] @ rotation.T + tvec
    center = (face_camera[:4].mean(axis=0) + face_camera[4:].mean(axis=0)) / 2
    distance = float(np.linalg.norm(center))
    if not np.isfinite(center).all() or distance < MIN_DISTANCE_MM or center[2] <= 0:
        raise ValueError("Invalid face pose")
    errors = np.linalg.norm(_project(model[:count], rotation, tvec, camera)[1] - image, axis=1)
    error = float(math.sqrt(np.sum(weights * errors ** 2) / np.sum(weights)))
    plain_error = float(np.sqrt(np.mean(errors ** 2)))
    # 게이트는 Huber 가중 오차로 본다: 한두 점이 튀어도 나머지가 자세를 지지하면 버리지 않는다(품질에는 가중 오차를 쓴다)
    delta = info.get("delta")
    robust = weights * np.minimum(1.0, delta / np.maximum(errors, 1e-12)) if delta else weights
    robust_error = float(math.sqrt(np.sum(robust * errors ** 2) / np.sum(robust)))
    if not np.isfinite(error) or robust_error > eye_span * MAX_ERROR_RATIO:
        raise ValueError("Face landmarks do not fit the normalization template")
    return {"rvec": rvec, "tvec": tvec, "raw": raw, "eye_span": eye_span, "error": error,
            "plain_error": plain_error, "extended": extended, "iterations": info["iterations"]}


def solve_head_pose(points, camera, distortion, estimator=None, stamp_ms=None):
    """얼굴 점 → (정규화 warp 행렬, head 정보). tracker.face_warp의 상위 호환.
    확장 점이 채워져 있으면 12점 강건 풀이, 아니면 6점 풀이. 진짜로 말이 안 되는 자세만 ValueError."""
    model = estimator.model.template(True) if estimator else FACE_3D_EXT.copy()
    fit = None
    if extended_available(points):
        try:
            fit = _solve(points, camera, distortion, model, True)
        except ValueError:
            fit = None      # 확장 점이 이상하면 핵심 6점으로 한 번 더 시도한다
    if fit is None:
        fit = _solve(points, camera, distortion, model, False)
    rvec, tvec = fit["rvec"], fit["tvec"]
    yaw, pitch, _ = head_angles(cv2.Rodrigues(rvec)[0])
    if estimator is not None:
        if estimator.adapt:
            estimator.model.update(fit["raw"], camera, distortion, rvec, tvec, yaw, pitch, fit["plain_error"],
                                   fit["eye_span"], fit["extended"])
        if estimator.smooth:
            rvec, tvec = estimator.smoother.update(rvec, tvec, stamp_ms)
    quality = pose_quality(fit["error"], fit["eye_span"], yaw, pitch)
    return _build_output(model[:6], rvec, tvec, camera, quality)


def _build_output(model6, rvec, tvec, camera, quality):
    rotation = cv2.Rodrigues(rvec)[0]
    face_camera = (rotation @ model6.T + tvec.reshape(3, 1)).T
    # ETH-XGaze 정규화 중심: 눈 구석 4점 평균과 코 2점 평균의 중점
    center = (face_camera[:4].mean(axis=0) + face_camera[4:].mean(axis=0)) / 2
    distance = np.linalg.norm(center)
    forward = center / distance
    down = np.cross(forward, rotation[:, 0])
    down /= max(np.linalg.norm(down), 1e-8)
    right = np.cross(down, forward)
    right /= max(np.linalg.norm(right), 1e-8)
    transform = np.stack([right, down, forward])
    scale = np.diag([1.0, 1.0, NORMALIZED_DISTANCE / distance])
    warp = NORMALIZED_CAMERA @ scale @ transform @ np.linalg.inv(camera)
    yaw, pitch, roll = head_angles(rotation)
    # 안구 회전 중심은 눈 구석 중점에서 머리 안쪽(+z)으로 들어간 곳. 왼쪽/오른쪽은 영상 기준(33·133 / 362·263)
    inward = EYE_DEPTH_OFFSET_MM * rotation[:, 2]
    left_eye = face_camera[0:2].mean(axis=0) + inward
    right_eye = face_camera[2:4].mean(axis=0) + inward
    eye_center = (left_eye + right_eye) / 2

    def mm(v):
        return [round(float(x), 1) for x in v]

    head = {"headRoll": round(roll, 1),
            "headDistance": round(float(distance)),
            "headPitch": round(pitch, 1),
            "headYaw": round(yaw, 1),
            "normRotation": [round(float(v), 5) for v in transform.reshape(-1)],
            "faceCenter": mm(center),
            "eyeCenter": mm(eye_center),
            "leftEyeCenter": mm(left_eye),
            "rightEyeCenter": mm(right_eye),
            "headRotation": [round(float(v), 5) for v in rotation.reshape(-1)],
            "poseQuality": round(float(quality), 3),
            "faceAngle": [round(float(np.degrees(np.arctan2(center[0], center[2]))), 2),
                          round(float(np.degrees(np.arctan2(center[1], center[2]))), 2)]}
    return warp, head
