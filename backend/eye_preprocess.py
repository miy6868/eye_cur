"""눈꺼풀 윤곽 여러 점 · 홍채 기준 개구도 · 눈별 가시성 전처리.

MediaPipe FaceMesh(refine_landmarks=True, 478점)의 랜드마크만 쓰는 순수 numpy 계산이다.
(sklearn / scipy / opencv 불필요, tracker.py의 `mp.solutions.face_mesh`와 같은 점 번호를 쓴다.)

좌표 규약 (tracker.py의 `iris_offset`, `face_warp`와 동일)
- points는 영상 픽셀 좌표 (N, 2) 또는 (N, 3). z열이 있어도 앞 두 열(x, y)만 쓴다.
- eye 0 / "left"  = 영상 왼쪽 눈: 바깥 구석 33, 안쪽 구석 133 (FACE_3D에서 X < 0).
- eye 1 / "right" = 영상 오른쪽 눈: 안쪽 구석 362, 바깥 구석 263 (FACE_3D에서 X > 0).
- headYaw 부호: rvec = [0, +0.1, 0] 이면 headYaw = -5.7°, 이때 영상 왼쪽 눈(X < 0)이
  카메라에서 멀어지고(가려지는 눈) 오른쪽 눈이 카메라 쪽으로 온다.
  따라서 headYaw < 0 이면 왼쪽 눈, headYaw > 0 이면 오른쪽 눈이 "먼 눈"이다.

잘못된 입력(점 부족, NaN/Inf, 너비 0)은 예외 대신 0.0 또는 None으로 돌려준다.
예외는 eye 인자가 잘못됐을 때(프로그래머 실수)만 ValueError로 낸다.
"""

import math

import numpy as np

# 눈별 랜드마크 번호. corners는 tracker.py의 iris_offset과 같은 순서(a → b가 영상 +x 방향)다.
# pairs는 위·아래 눈꺼풀 세로 쌍 3개: 눈꺼풀 윤곽의 앞·가운데·뒤쪽을 고르게 본다.
_EYES = (
    {"name": "left", "corners": (33, 133), "pairs": ((160, 144), (159, 145), (158, 153))},
    {"name": "right", "corners": (362, 263), "pairs": ((385, 380), (386, 374), (387, 373))},
)
_EYE_NAMES = {"left": 0, "right": 1}

# 홍채 중심과 둘레 4점(오른쪽·위·왼쪽·아래 순서라 0-2, 1-3이 서로 마주 보는 점이다)
_IRIS = ((468, (469, 470, 471, 472)), (473, (474, 475, 476, 477)))
_IRIS_POINTS = 478

_MIN_SPAN = 1e-6  # 눈 너비 · 홍채 지름이 이보다 작으면 퇴화로 본다

# 눈이 보이는 정도(yaw): 이 각도까지는 두 눈 모두 1.0, 먼 눈은 _YAW_FAR에서 _MIN_WEIGHT까지 내려간다
_YAW_FREE = 15.0
_YAW_FAR = 40.0
_MIN_WEIGHT = 0.25

# cos(yaw) 보정 하한: 약 43.9° 넘는 돌림에서는 과보정을 막으려고 0.72에서 멈춘다
_MIN_COS = 0.72


def _eye_index(eye):
    """eye 인자("left"/"right"/0/1)를 0 또는 1로 바꾼다. 그 밖의 값은 ValueError"""
    if isinstance(eye, str):
        key = eye.strip().lower()
        if key in _EYE_NAMES:
            return _EYE_NAMES[key]
    elif isinstance(eye, (int, np.integer)) and not isinstance(eye, (bool, np.bool_)):
        if int(eye) in (0, 1):
            return int(eye)
    raise ValueError(f"eye must be 'left', 'right', 0 or 1, got {eye!r}")


def _to_xy(points):
    """list/tuple/ndarray (N, 2|3)를 float64 (N, 2)로 바꾼다. 모양이 안 맞으면 None"""
    try:
        array = np.asarray(points, dtype=np.float64)
    except (TypeError, ValueError):
        return None
    if array.ndim != 2 or array.shape[1] < 2:
        return None
    return array[:, :2]


def _usable(xy, ids):
    """필요한 랜드마크가 모두 존재하고 유한한 값인지"""
    if len(xy) <= max(ids):
        return False
    return bool(np.isfinite(xy[list(ids)]).all())


def _clean_angle(value):
    """각도 입력을 float으로. 숫자가 아니거나 NaN/Inf이면 0.0(정면으로 간주)"""
    try:
        angle = float(value)
    except (TypeError, ValueError):
        return 0.0
    return angle if math.isfinite(angle) else 0.0


def _smoothstep(t):
    """0~1로 자른 뒤 3t² - 2t³ (양 끝에서 기울기 0이라 가중치가 뚝 꺾이지 않는다)"""
    t = min(max(t, 0.0), 1.0)
    return t * t * (3.0 - 2.0 * t)


def _cos_factor(yaw_deg):
    """돌림에 따른 가로 단축 보정 계수 cos(yaw)를 [0.72, 1.0]으로 자른 값"""
    return min(max(math.cos(math.radians(_clean_angle(yaw_deg))), _MIN_COS), 1.0)


def _eye_geometry(xy, k):
    """k번 눈의 (눈 너비, 세로 쌍 3개의 거리 d1, d2, d3). 퇴화하면 None"""
    spec = _EYES[k]
    ids = list(spec["corners"]) + [i for pair in spec["pairs"] for i in pair]
    if not _usable(xy, ids):
        return None
    with np.errstate(all="ignore"):
        a, b = xy[list(spec["corners"])]
        width = float(np.linalg.norm(b - a))
        gaps = [float(np.linalg.norm(xy[u] - xy[l])) for u, l in spec["pairs"]]
    if not math.isfinite(width) or width <= _MIN_SPAN or not all(math.isfinite(g) for g in gaps):
        return None
    return width, gaps


def multi_point_ear(points, eye):
    """눈꺼풀 세로 쌍 3개를 평균낸 EAR = (d(v1) + d(v2) + d(v3)) / (3 · 눈 너비).

    - eye "left"/0: 구석 33(바깥)·133(안쪽), 쌍 (160,144) (159,145) (158,153)
    - eye "right"/1: 구석 362(안쪽)·263(바깥), 쌍 (385,380) (386,374) (387,373)
    기존 2쌍 EAR보다 눈꺼풀 한 점의 떨림에 덜 흔들린다.
    점이 모자라거나 NaN/Inf이거나 눈 너비가 거의 0이면 0.0을 돌려준다.
    eye 인자가 잘못되면 ValueError.
    """
    k = _eye_index(eye)
    xy = _to_xy(points)
    if xy is None:
        return 0.0
    geometry = _eye_geometry(xy, k)
    if geometry is None:
        return 0.0
    width, gaps = geometry
    return float((gaps[0] + gaps[1] + gaps[2]) / (3.0 * width))


def _iris_clusters(xy):
    """눈별 (홍채 중심 xy, 홍채 지름). 눈 순서는 [왼쪽 눈, 오른쪽 눈]. 못 구하면 None.

    홍채 지름: 둘레 4점으로 가로 지름 dist(p0, p2)와 세로 지름 dist(p1, p3)의 평균을 쓴다.
    완전한 원이면 반지름 r에서 가로·세로 지름이 모두 2r이고 2·평균(둘레~중심 거리)도 2r로
    셋이 똑같다. 지름 쪽 식은 중심 추정이 조금 어긋나도 영향을 받지 않아 더 안정적이다.

    클러스터(468~472 / 473~477)와 눈의 짝은 번호로 외우지 않고 눈 중심과의 거리로 정한다.
    눈마다 가까운 쪽을 따로 고르면 두 눈이 같은 클러스터를 고를 수 있으므로,
    두 가지 짝짓기(그대로/맞바꿈) 중 거리 합이 작은 쪽을 쓴다. 정상 입력에서는 각자 가까운 쪽과 같다.
    """
    ids = [33, 133, 362, 263] + [i for center, ring in _IRIS for i in (center, *ring)]
    if len(xy) < _IRIS_POINTS or not _usable(xy, ids):
        return None
    with np.errstate(all="ignore"):
        clusters = []
        for center, ring in _IRIS:
            p = xy[list(ring)]
            diameter = (np.linalg.norm(p[0] - p[2]) + np.linalg.norm(p[1] - p[3])) / 2.0
            clusters.append((xy[center], float(diameter)))
        middles = [(xy[33] + xy[133]) / 2.0, (xy[362] + xy[263]) / 2.0]
        straight = np.linalg.norm(clusters[0][0] - middles[0]) + np.linalg.norm(clusters[1][0] - middles[1])
        swapped = np.linalg.norm(clusters[0][0] - middles[1]) + np.linalg.norm(clusters[1][0] - middles[0])
    result = [clusters[0], clusters[1]] if straight <= swapped else [clusters[1], clusters[0]]
    if not all(math.isfinite(d) and d > _MIN_SPAN for _, d in result):
        return None
    return result


def lid_to_iris_ratio(points):
    """[왼쪽, 오른쪽] 눈의 (눈꺼풀 세로 쌍 3개 평균 열림) ÷ 홍채 지름.

    눈 너비 대신 홍채 지름으로 나누므로 눈 크기·거리·가로 단축에 거의 흔들리지 않는 개구도다.
    478점이 아니거나(홍채 점 없음) 값이 NaN/Inf이거나 홍채 지름이 퇴화하면 None.
    """
    xy = _to_xy(points)
    if xy is None:
        return None
    clusters = _iris_clusters(xy)
    if clusters is None:
        return None
    ratios = []
    for k in (0, 1):
        geometry = _eye_geometry(xy, k)
        if geometry is None:
            return None
        ratios.append(float(sum(geometry[1]) / 3.0 / clusters[k][1]))
    return ratios


def yaw_eye_weights(head_yaw_deg):
    """머리 좌우 돌림(headYaw, 도)에 따른 눈별 가시성 가중치 [왼쪽, 오른쪽] (0.25~1.0).

    - |yaw| <= 15°: [1.0, 1.0]
    - yaw < -15°: 왼쪽 눈이 먼 눈 → 왼쪽만 smoothstep으로 -40°에서 0.25까지 내려감
    - yaw > +15°: 오른쪽 눈이 먼 눈 → 오른쪽만 +40°에서 0.25까지 내려감 (40° 넘으면 0.25 유지)
    NaN/Inf 등 숫자가 아닌 입력은 [1.0, 1.0].
    """
    try:
        yaw = float(head_yaw_deg)
    except (TypeError, ValueError):
        return [1.0, 1.0]
    if not math.isfinite(yaw):
        return [1.0, 1.0]
    t = (abs(yaw) - _YAW_FREE) / (_YAW_FAR - _YAW_FREE)
    far = 1.0 - (1.0 - _MIN_WEIGHT) * _smoothstep(t)
    if yaw < 0:
        return [far, 1.0]
    return [1.0, far]


def yaw_compensated_ear(points, head_yaw_deg=0.0):
    """[왼쪽, 오른쪽] 다점 EAR에 가로 단축 보정을 한 값.

    고개를 θ만큼 돌리면 투영된 눈 너비가 cos(θ)배로 줄어 EAR = 높이 / (너비 · cos θ)가
    실제보다 커 보인다. 그래서 원래 EAR을 되찾으려면 raw EAR에 cos θ를 곱한다.
    cos 계수는 [0.72, 1.0]으로 자른다: 큰 돌림에서 점 오차가 곱해져 과보정되는 것을 막고,
    yaw = 0°에서는 계수가 정확히 1.0이라 raw 값 그대로다. yaw가 NaN/Inf면 0.0으로 본다.
    """
    factor = _cos_factor(head_yaw_deg)
    return [multi_point_ear(points, "left") * factor, multi_point_ear(points, "right") * factor]


def _iris_offsets(xy, clusters):
    """눈별 [가로, 세로] 홍채 오프셋(눈 너비 단위). tracker.py의 iris_offset과 같은 축 정의.

    가로 = 구석 a→b 방향(영상 +x)으로 눈 가운데에서 얼마나 벗어났는지, 세로 = 그 수직(아래가 +).
    눈 너비가 퇴화한 눈은 None.
    """
    offsets = []
    for k, (iris, _) in enumerate(clusters):
        a, b = xy[list(_EYES[k]["corners"])]
        width = float(np.linalg.norm(b - a))
        if not math.isfinite(width) or width <= _MIN_SPAN:
            offsets.append(None)
            continue
        axis = (b - a) / width
        d = (iris - (a + b) / 2.0) / width
        offsets.append([float(d @ axis), float(axis[0] * d[1] - axis[1] * d[0])])
    return offsets


def _weighted_mean(values, weights):
    """None을 건너뛰고 가중 평균. 쓸 수 있는 값이 없으면 None. 값은 같은 길이의 리스트 또는 숫자"""
    pairs = [(v, w) for v, w in zip(values, weights) if v is not None]
    total = sum(w for _, w in pairs)
    if not pairs or total <= 0:
        return None
    if isinstance(pairs[0][0], (list, tuple)):
        return [sum(v[i] * w for v, w in pairs) / total for i in range(len(pairs[0][0]))]
    return sum(v * w for v, w in pairs) / total


def _pose_factor(yaw, pitch):
    """머리 자세 점수 (0.5~1.0): 정면 근처는 1.0, 큰 돌림·끄덕임만 최대 절반까지 깎는다"""
    yaw_part = 1.0 - 0.5 * _smoothstep((abs(yaw) - 20.0) / 40.0)
    pitch_part = 1.0 - 0.5 * _smoothstep((abs(pitch) - 20.0) / 30.0)
    return yaw_part * pitch_part


def _quality(geometries, ears, weights, lid_ratios, offsets, yaw, pitch):
    """eyeQuality(0~1) 계산. 원인별 점수를 곱한다.

    작은 눈(EAR 0.08~0.16)이 깎이지 않도록 EAR의 절대 크기는 거의 보지 않고(0.04 이상이면 만점),
    극단적 자세·눈 폭이 몇 px뿐인 경우·한쪽 눈만 보임·심한 가림(감김)만 낮춘다.
    """
    valid = [g is not None for g in geometries]
    if not any(valid):
        return 0.0
    # 눈 폭(px): 8px 이하는 점수 0, 22px 이상이면 만점. 눈별 가시성 가중치로 평균
    spans = [None if g is None else min(max((g[0] - 8.0) / 14.0, 0.0), 1.0) for g in geometries]
    span = _weighted_mean(spans, weights)
    # 한쪽 눈만 쓸 수 있으면 대칭 확인이 불가능하므로 0.7배
    single = 1.0 if all(valid) else 0.7
    symmetry = 1.0
    if all(valid):
        widths = [g[0] for g in geometries]
        low = min(weights)  # 먼 눈은 원래 비대칭이므로 가중치가 낮을수록 비대칭을 덜 따진다
        symmetry *= 1.0 - 0.5 * (1.0 - min(widths) / max(widths)) * low
        asym = abs(ears[0] - ears[1]) / max(ears[0] + ears[1], 0.04)
        symmetry *= 1.0 - 0.4 * min(asym, 1.0) * low
    # 눈이 완전히 감기면 0.4, EAR 0.04 이상이면 1.0 (작은 눈은 깎지 않는다)
    mean_ear = _weighted_mean([e if v else None for e, v in zip(ears, valid)], weights)
    aperture = 0.4 + 0.6 * min(max(mean_ear / 0.04, 0.0), 1.0)
    # 홍채가 있으면: 눈꺼풀이 홍채를 거의 다 덮었거나(열림/지름 < 0.2) 홍채가 눈 밖에 있으면 깎는다
    iris = 1.0
    if lid_ratios is not None:
        ratio = _weighted_mean(lid_ratios, weights)
        iris = 0.7 + 0.3 * min(max(ratio / 0.2, 0.0), 1.0)
    if offsets is not None and any(o is not None and abs(o[0]) > 0.5 for o in offsets):
        iris *= 0.5
    return float(min(max(span * single * symmetry * aperture * iris * _pose_factor(yaw, pitch), 0.0), 1.0))


def eye_quality_metrics(points, head_yaw_deg=0.0, head_pitch_deg=0.0):
    """눈 전처리 결과를 한 번에 계산해 dict로 돌려준다.

    {"earPairs": [왼쪽, 오른쪽] yaw 보정 EAR,
     "lidToIris": [왼쪽, 오른쪽] 열림/홍채 지름 또는 None(468점 등),
     "eyeWeights": [왼쪽, 오른쪽] 가시성 가중치,
     "eyeQuality": 0~1 종합 품질,
     "iris3dOffset": [gx, gy] 또는 None}

    iris3dOffset: 눈 너비 단위 홍채 오프셋(tracker.py의 iris_offset과 같은 축)의 가중 평균.
    먼 눈을 eyeWeights만큼 덜 반영하고, 가로 성분 gx는 약한 cos(yaw) 보정을 한다.
    (오프셋은 분자·분모가 같이 줄어 이론상 거의 불변이므로, EAR의 전체 보정이 아니라
    계수의 절반 강도 1 / (0.5 + 0.5·cos)만 쓴다.)
    점이 478개 미만이거나 퇴화하면 None. 입력이 모두 잘못되어도 예외 없이 안전한 값을 낸다.
    """
    yaw = _clean_angle(head_yaw_deg)
    pitch = _clean_angle(head_pitch_deg)
    weights = yaw_eye_weights(yaw)
    ears = yaw_compensated_ear(points, yaw)
    lid_ratios = lid_to_iris_ratio(points)
    xy = _to_xy(points)

    geometries = [None, None]
    offsets = None
    iris3d = None
    if xy is not None:
        geometries = [_eye_geometry(xy, 0), _eye_geometry(xy, 1)]
        clusters = _iris_clusters(xy)
        if clusters is not None:
            offsets = _iris_offsets(xy, clusters)
            mean = _weighted_mean(offsets, weights)
            if mean is not None:
                stability = 0.5 + 0.5 * _cos_factor(yaw)
                iris3d = [mean[0] / stability, mean[1]]
    return {
        "earPairs": ears,
        "lidToIris": lid_ratios,
        "eyeWeights": weights,
        "eyeQuality": _quality(geometries, ears, weights, lid_ratios, offsets, yaw, pitch),
        "iris3dOffset": iris3d,
    }
