"""카메라 내부 파라미터(초점거리·중심·렌즈 왜곡): 파일 읽기, 영상 크기 맞추기, 왜곡 펴기, 체스판으로 재기.

scripts/calibrate_camera.py가 휴대폰·태블릿 화면에 띄운 체스판으로 재서 JSON으로 저장하고,
Tracker가 config.toml camera_intrinsics로 읽는다. 재지 않으면 Tracker는 추정값(estimate_camera_matrix: 초점거리 ≈ 영상 긴 변 × 0.82)을 쓴다.
camera_intrinsics = "auto"면 저장소 폴더의 camera_intrinsics.json을 자동으로 읽는다(없으면 추정값).
"""
import json
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]


def intrinsics_path(value):
    """config 값 → 파일 경로. 상대 경로는 서버를 어디서 켜든 저장소 폴더 기준으로 찾는다."""
    path = Path(value).expanduser()
    return path if path.is_absolute() else ROOT / path


def estimate_camera_matrix(width, height, hfov_factor=0.82):
    """재지 않은 카메라의 추정 카메라 행렬(핀홀, 렌즈 왜곡 없음). 중심은 영상 한가운데, 초점거리 = hfov_factor × 영상 긴 변.

    일반 노트북·USB 웹캠의 실제 초점거리는 영상 긴 변의 약 0.70~0.85배라서, 기존처럼 1.0배로 잡으면
    초점거리가 크게 틀린다. 중간값 0.82를 쓰면 미보정 초점거리 오차를 기존의 절반 수준으로 줄인다.
    """
    focal = float(hfov_factor) * float(max(width, height))
    return np.array([[focal, 0.0, width / 2.0],
                     [0.0, focal, height / 2.0],
                     [0.0, 0.0, 1.0]], dtype=np.float64)


def _load_auto_intrinsics():
    """저장소 폴더의 camera_intrinsics.json을 읽는다. 없으면 조용히 None, 깨졌으면 짧은 경고 후 None(학교 PC에서도 죽지 않게)."""
    path = ROOT / "camera_intrinsics.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("JSON 최상위가 객체가 아닙니다.")
        if "camera_matrix" not in data:
            raise ValueError("camera_matrix가 없습니다.")
        camera = np.array(data["camera_matrix"], dtype=np.float64)
        if camera.shape != (3, 3):
            raise ValueError("camera_matrix는 3×3이어야 합니다.")
        if not np.all(np.isfinite(camera)) or camera[0, 0] <= 0 or camera[1, 1] <= 0:
            raise ValueError("camera_matrix 값이 유한하지 않거나 초점거리가 0 이하입니다.")
        distortion = np.array(data.get("dist_coefficients", []), dtype=np.float64).reshape(-1)
        if not np.all(np.isfinite(distortion)):
            raise ValueError("dist_coefficients 값이 유한하지 않습니다.")
    except (OSError, UnicodeDecodeError, ValueError, TypeError) as e:  # json.JSONDecodeError는 ValueError의 하위 클래스
        print(f"camera_intrinsics.json 파일을 읽지 못해 추정값을 씁니다: {e}", flush=True)
        return None
    data["camera_matrix"] = camera
    data["dist_coefficients"] = distortion
    return data


def load_intrinsics(value):
    """config.toml camera_intrinsics → {"camera_matrix", "dist_coefficients", "image_size"?} 또는 None(비었으면).

    "auto"(대소문자·공백 무시)는 저장소 폴더의 camera_intrinsics.json이 있으면 읽고, 없거나 깨졌으면 None(추정값)."""
    if not value:
        return None
    if isinstance(value, str) and value.strip().lower() == "auto":
        return _load_auto_intrinsics()
    data = json.loads(intrinsics_path(value).read_text(encoding="utf-8-sig"))
    camera = np.array(data["camera_matrix"], dtype=np.float64)
    if camera.shape != (3, 3):
        raise ValueError("camera_matrix는 3×3이어야 합니다.")
    data["dist_coefficients"] = np.array(data.get("dist_coefficients", []), dtype=np.float64).reshape(-1)
    data["camera_matrix"] = camera
    return data


def scaled_camera(camera, measured_size, size):
    """잰 크기와 지금 영상 크기가 다르면 같은 비율로 줄이거나 늘린다. 가로세로 비율이 다르면 None(다른 화각이라 못 쓴다)."""
    if not measured_size or tuple(measured_size) == tuple(size):
        return camera.copy()
    (mw, mh), (w, h) = measured_size, size
    if abs(mw / mh - w / h) > 0.01:
        return None
    scale = w / mw
    result = camera.copy()
    result[:2] *= scale
    result[2] = [0, 0, 1]
    return result


class Undistorter:
    """영상마다 cv2.undistort를 부르면 펴는 표를 매번 다시 계산한다(1080p에서 수십 ms).
    크기마다 표(remap)를 한 번만 만들고 다시 쓴다."""

    def __init__(self, intrinsics):
        self.intrinsics = intrinsics
        self.size = None
        self.camera = None
        self.maps = None
        self.warning = None

    def apply(self, frame):
        """frame → (편 영상, 카메라 행렬). 쓸 수 없으면 (원래 영상, None): 호출한 쪽이 추정값을 쓴다."""
        height, width = frame.shape[:2]
        if self.size != (width, height):
            self.size = (width, height)
            self.camera = scaled_camera(self.intrinsics["camera_matrix"], self.intrinsics.get("image_size"), self.size)
            self.maps = None
            if self.camera is None:
                self.warning = (f"카메라 파라미터를 잰 크기 {self.intrinsics.get('image_size')}와 지금 영상 {list(self.size)}의 "
                                "가로세로 비율이 달라 추정값을 씁니다. 지금 크기로 다시 재 주세요.")
                print(self.warning, flush=True)  # 서버 터미널에 한 번(크기가 바뀔 때만) 남긴다
            else:
                self.warning = None
                distortion = self.intrinsics["dist_coefficients"]
                if np.any(distortion):
                    self.maps = cv2.initUndistortRectifyMap(self.camera, distortion, None, self.camera, self.size, cv2.CV_16SC2)
        if self.camera is None:
            return frame, None
        if self.maps is None:
            return frame, self.camera
        return cv2.remap(frame, *self.maps, cv2.INTER_LINEAR), self.camera


# ── 체스판으로 재기(scripts/calibrate_camera.py) ──

def board_image(columns, rows, square_px=160, margin_px=None):
    """칸 columns×rows개 체스판 그림(흰 여백 포함). 안쪽 꼭짓점은 (columns-1)×(rows-1)개."""
    margin = square_px if margin_px is None else margin_px
    image = np.full((rows * square_px + 2 * margin, columns * square_px + 2 * margin), 255, np.uint8)
    for r in range(rows):
        for c in range(columns):
            if (r + c) % 2 == 0:
                y, x = margin + r * square_px, margin + c * square_px
                image[y:y + square_px, x:x + square_px] = 0
    return image


def board_points(columns, rows, square_mm):
    """안쪽 꼭짓점의 실제 위치(mm, 판 위 z = 0). findChessboardCorners와 같은 순서(줄마다 왼쪽→오른쪽)."""
    inner = (columns - 1, rows - 1)
    grid = np.mgrid[0:inner[0], 0:inner[1]].T.reshape(-1, 2)
    points = np.zeros((len(grid), 3), np.float32)
    points[:, :2] = grid * square_mm
    return points


def find_corners(gray, columns, rows):
    """영상에서 안쪽 꼭짓점을 찾는다. 화면에 띄운 판은 무아레·반사가 있어 SB(더 강한 방식)를 먼저 쓴다."""
    inner = (columns - 1, rows - 1)
    ok, corners = cv2.findChessboardCornersSB(gray, inner, flags=cv2.CALIB_CB_NORMALIZE_IMAGE | cv2.CALIB_CB_EXHAUSTIVE)
    if ok:
        return corners.reshape(-1, 1, 2).astype(np.float32)
    ok, corners = cv2.findChessboardCorners(gray, inner, cv2.CALIB_CB_ADAPTIVE_THRESH | cv2.CALIB_CB_NORMALIZE_IMAGE)
    if not ok:
        return None
    criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.01)
    return cv2.cornerSubPix(gray, corners, (11, 11), (-1, -1), criteria)


def is_new_view(corners, previous, size, min_move=0.08):
    """앞서 담은 장면들과 판의 자리·크기·기울기가 충분히 다를 때만 담는다(같은 자세만 여러 장이면 초점거리가 안 잡힌다)."""
    diagonal = float(np.hypot(*size))
    points = corners.reshape(-1, 2)
    center = points.mean(axis=0)
    span = np.ptp(points, axis=0)
    for other in previous:
        o = other.reshape(-1, 2)
        moved = np.linalg.norm(center - o.mean(axis=0)) / diagonal
        resized = np.abs(span - np.ptp(o, axis=0)).max() / diagonal
        if moved < min_move and resized < min_move / 2:
            return False
    return True


def calibrate(object_points, image_points, size):
    """여러 장면의 꼭짓점 → (오차 px, 카메라 행렬, 왜곡 계수 5개). 오차는 다시 투영한 꼭짓점이 찾은 자리에서 벗어난 RMS."""
    error, camera, distortion, _, _ = cv2.calibrateCamera(object_points, image_points, size, None, None)
    return float(error), camera, distortion.reshape(-1)[:5]


def intrinsics_json(camera, distortion, size, **extra):
    return {"camera_matrix": np.round(camera, 4).tolist(), "dist_coefficients": np.round(distortion, 6).tolist(),
            "image_size": list(size), **extra}
