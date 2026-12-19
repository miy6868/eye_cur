"""시선 값을 정규화 공간에서 카메라 기준으로 되돌리는 계산(numpy만 씀).

UniGaze는 얼굴을 '정면 가상 카메라'로 정규화한 이미지에서 시선을 낸다. 그 각도는 정규화 회전 기준이라,
고개를 기울이거나 자리를 옮기면 같은 화면 점을 봐도 값이 달라진다. UniGaze 공식 예제
(unigaze/predict_gaze_video.py `denormalize_predicted_gaze`)처럼 회전의 역(전치)을 곱해 카메라 기준으로 되돌린다.

벡터 규칙은 UniGaze(gazelib `pitchyaw_to_vector`)와 같다: [cos(p)·sin(y), sin(p), cos(p)·cos(y)].
이 벡터는 실제 시선(눈 → 보는 곳)의 반대 방향이다(공식 예제도 -벡터로 시선을 그린다).
"""
import numpy as np

# 시선이 카메라 평면과 거의 나란하면(뒤를 보는 등) 교점이 무한히 멀어진다. 이보다 작으면 교점을 내지 않는다
MIN_FORWARD = 0.2


def pitchyaw_to_vector(pitch, yaw):
    return np.array([np.cos(pitch) * np.sin(yaw), np.sin(pitch), np.cos(pitch) * np.cos(yaw)])


def vector_to_yaw_pitch(vector):
    """벡터 → [좌우(yaw), 위아래(pitch)] 라디안. 보정·기록이 쓰는 [좌우, 위아래] 순서."""
    vector = vector / np.linalg.norm(vector)
    return [float(np.arctan2(vector[0], vector[2])), float(np.arcsin(np.clip(vector[1], -1, 1)))]


def denormalize(gaze, rotation):
    """gaze: 정규화 공간 [yaw, pitch], rotation: 정규화 회전(3×3, 행 = right, down, forward).
    → 카메라 기준 벡터(UniGaze 규칙)와 [yaw, pitch]."""
    vector = np.asarray(rotation, dtype=np.float64).reshape(3, 3).T @ pitchyaw_to_vector(gaze[1], gaze[0])
    vector /= np.linalg.norm(vector)
    return vector, vector_to_yaw_pitch(vector)


def plane_point(center, vector):
    """눈(얼굴 중심, 카메라 기준 mm)에서 나간 시선이 카메라를 지나고 카메라 축에 수직인 평면(z = 0)과 만나는 점 [x, y] mm.
    노트북 화면은 대략 이 평면 위에 있어서, 머리가 옮겨 가도 같은 화면 점이면 같은 값이 된다.
    화면이 기울어진 정도·화면 위치는 보정 회귀가 흡수한다. 교점이 없으면 None."""
    center = np.asarray(center, dtype=np.float64)
    if vector[2] < MIN_FORWARD or center[2] <= 0:
        return None
    # 실제 시선 방향은 -vector: center + s·(-vector)의 z가 0이 되는 s
    point = center - (center[2] / vector[2]) * vector
    return [float(point[0]), float(point[1])]


def apply_head_kappa(gaze, kappa=(0.0, 0.0), gain=(1.0, 1.0)):
    """정규화(머리 기준) 공간의 시선에 이득(gain)과 개인 시각축 오프셋(kappa)을 적용한다.

    gaze·kappa·gain 모두 [yaw(좌우), pitch(위아래)] 순서이고, 각도는 라디안이다.
    부호 규칙은 gaze와 같다(yaw·pitch 양의 방향이 UniGaze 벡터 규칙의 양의 방향).
    결과 = [gain_yaw · yaw + kappa_yaw, gain_pitch · pitch + kappa_pitch].

    반드시 denormalize(카메라 기준으로 되돌리기) '전에' 적용해야 한다. kappa는 머리에 붙어 있는 값이라
    머리를 돌리거나 기울여도 머리 좌표계에서는 늘 같다. 화면(카메라) 공간에서 더하면 머리 yaw/roll에 따라 어긋난다."""
    return [float(gain[0] * gaze[0] + kappa[0]), float(gain[1] * gaze[1] + kappa[1])]


def plane_point_tilted(origin, vector, tilt_pitch_rad=0.0, depth_scale=1.0, plane_z=0.0):
    """시선(원점 origin, 카메라 기준 mm)이 기울어진 화면 평면과 만나는 점을 화면 평면 좌표 [px, py] mm로 낸다.

    - 시선 광선: scaled_origin + s·(-vector). vector는 UniGaze 규칙이라 실제 시선은 -vector 방향이다.
    - scaled_origin = [x, y, z · depth_scale]: 카메라 초점거리 추정 오차 때문에 깊이(z)가 일정 비율로 틀어지므로
      깊이만 depth_scale로 보정한다(1.0이면 보정 없음).
    - 화면 평면: 점 (0, 0, plane_z)를 지나고, 카메라 X축을 중심으로 tilt_pitch_rad만큼 기울어져 있다.
      단위 법선 normal = [0, sin t, cos t], 평면 안의 직교 축은 u = [1, 0, 0](오른쪽), v = [0, cos t, -sin t](아래쪽).
      반환값은 교점을 (0, 0, plane_z) 기준으로 u, v에 투영한 [px, py]다.
    - tilt=0, depth_scale=1, plane_z=0이면 plane_point(origin, vector)와 같은 값이다(z=0 평면의 [x, y]).
    - JS(pose_model.js)와 같은 식을 쓴다. 바꾸면 양쪽을 함께 바꿔야 한다.

    시선이 평면과 거의 나란하거나(vector·normal < MIN_FORWARD), 눈이 평면 뒤에 있거나(부호 있는 거리 ≤ 0),
    depth_scale ≤ 0이거나, 값이 유한하지 않으면 None."""
    origin = np.asarray(origin, dtype=np.float64)
    vector = np.asarray(vector, dtype=np.float64)
    depth_scale = float(depth_scale)
    scaled_origin = np.array([origin[0], origin[1], origin[2] * depth_scale], dtype=np.float64)
    normal = np.array([0.0, np.sin(tilt_pitch_rad), np.cos(tilt_pitch_rad)], dtype=np.float64)
    u = np.array([1.0, 0.0, 0.0], dtype=np.float64)
    v = np.array([0.0, np.cos(tilt_pitch_rad), -np.sin(tilt_pitch_rad)], dtype=np.float64)
    plane_origin = np.array([0.0, 0.0, float(plane_z)], dtype=np.float64)
    denom = float(np.dot(vector, normal))
    signed_dist = float(np.dot(scaled_origin - plane_origin, normal))
    if (not np.isfinite(denom) or not np.isfinite(signed_dist)
            or denom < MIN_FORWARD or signed_dist <= 0.0 or depth_scale <= 0.0):
        return None
    s = signed_dist / denom
    hit = scaled_origin - s * vector
    rel = hit - plane_origin
    return [float(np.dot(rel, u)), float(np.dot(rel, v))]


def project_pose_gaze(gaze, norm_rotation, origin, kappa=(0.0, 0.0), gain=(1.0, 1.0),
                      tilt_pitch_rad=0.0, depth_scale=1.0, plane_z=0.0):
    """정규화 시선 [yaw, pitch] → 화면 평면 좌표 [px, py] mm(교점이 없으면 None)를 한 번에 계산한다.
    순서: ① apply_head_kappa(정규화 공간에서 gain·kappa) → ② denormalize(카메라 기준 벡터) →
    ③ plane_point_tilted(기울어진 화면 평면과 교차). origin은 눈 중심(카메라 기준 mm)."""
    corrected = apply_head_kappa(gaze, kappa=kappa, gain=gain)
    vector, _ = denormalize(corrected, norm_rotation)
    return plane_point_tilted(origin, vector, tilt_pitch_rad=tilt_pitch_rad, depth_scale=depth_scale, plane_z=plane_z)


def gaze_inputs(gaze, head):
    """정규화 시선과 머리 정보(face_warp의 normRotation, faceCenter, 선택적으로 eyeCenter) → 프레임에 붙일 추가 시선 값.
    - gazeCamera: 카메라 기준 [yaw, pitch]. normRotation이 있고 faceCenter·eyeCenter 중 하나라도 있을 때 낸다.
    - gazePlane: faceCenter에서 나간 시선의 z = 0 평면 교점(예전과 같음).
    - gazeEyePlane: eyeCenter가 있을 때 eyeCenter에서 나간 시선의 교점. 눈 중심이 시선의 실제 원점이라
      얼굴 중심을 쓸 때 생기는 지렛대 오차(머리 pitch 등)가 없다.
    머리 정보가 없으면(normRotation이 없거나 faceCenter·eyeCenter가 모두 없으면) 빈 dict(예전처럼 정규화 시선만 쓴다)."""
    rotation, center, eye = head.get("normRotation"), head.get("faceCenter"), head.get("eyeCenter")
    if rotation is None or (center is None and eye is None):
        return {}
    vector, camera = denormalize(gaze, rotation)
    values = {"gazeCamera": camera}
    if center is not None:
        point = plane_point(center, vector)
        if point is not None:
            values["gazePlane"] = point
    if eye is not None:
        eye_point = plane_point(eye, vector)
        if eye_point is not None:
            values["gazeEyePlane"] = eye_point
    return values
