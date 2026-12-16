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


def gaze_inputs(gaze, head):
    """정규화 시선과 머리 정보(face_warp의 normRotation, faceCenter) → 프레임에 붙일 추가 시선 값.
    머리 정보가 없으면 빈 dict(예전처럼 정규화 시선만 쓴다)."""
    rotation, center = head.get("normRotation"), head.get("faceCenter")
    if rotation is None or center is None:
        return {}
    vector, camera = denormalize(gaze, rotation)
    values = {"gazeCamera": camera}
    point = plane_point(center, vector)
    if point is not None:
        values["gazePlane"] = point
    return values
