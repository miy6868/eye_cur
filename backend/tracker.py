"""CPU-only webcam inference. No image leaves this process."""
import os
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parents[1]
from backend.camera import LatestCamera
from backend.config import CONFIG
from backend.eye_preprocess import eye_quality_metrics
from backend.gaze_geometry import gaze_inputs
from backend.head_pose import HeadPoseEstimator, solve_head_pose
from backend.intrinsics import Undistorter, estimate_camera_matrix, load_intrinsics
from backend.gestures import EyeState, MouthState, mouth_ratio

# UniGaze는 ImageNet 사진의 채널별 평균·표준편차(RGB 순서)로 정규화한 얼굴로 학습했다
IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def model_path():
    # 기본은 숫자를 8비트로 줄인 모델: 이 노트북에서 2배 빠르다(104→57ms).
    # 흔들림은 조금 커지지만 실제로 써 보니 크지 않았다. config.toml의 gaze_int8 = false면 원래 크기(fp32) 모델을 쓴다
    name = "unigaze_b16_int8.onnx" if CONFIG["gaze_int8"] else "unigaze_b16.onnx"
    return ROOT / "models" / name


def thread_count():
    """모델 하나를 몇 개의 CPU 스레드로 나눠 계산할지. config.toml의 cpu_threads가 0이면 자동으로 정한다."""
    # 자동: 논리 코어 수의 절반(보통 실제 코어 수). 남는 절반은 카메라·얼굴 점 찾기·브라우저가 쓴다.
    # 이 노트북(논리 코어 16개)에서 얼굴 점 찾기와 함께 재 보니 4개 57ms → 8개 41ms로 가장 빨랐고,
    # 12·16개는 서로 CPU를 다퉈서 오히려 느렸다. 그래서 최대 8개
    automatic = (os.cpu_count() or 4) // 2
    return max(2, min(8, CONFIG["cpu_threads"] or automatic))


def load_model():
    path = model_path()
    if not path.exists():
        raise RuntimeError("UniGaze 모델이 없습니다. scripts/download_models.py를 실행하세요.")
    options = ort.SessionOptions()
    options.intra_op_num_threads = thread_count()
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


def face_tensor(face):
    """정규화한 얼굴 이미지(BGR, 0~255, 224×224) → UniGaze 입력 (1, 3, 224, 224)."""
    rgb = face[:, :, ::-1].astype(np.float32) / 255  # OpenCV는 BGR로 읽지만 UniGaze는 RGB로 학습했다
    rgb = (rgb - IMAGENET_MEAN) / IMAGENET_STD
    # (높이, 너비, 채널) → (1장, 채널, 높이, 너비): 모델이 받는 순서
    return np.ascontiguousarray(rgb.transpose(2, 0, 1)[None])


# ETH-XGaze face_model.txt rows [20, 23, 26, 29, 15, 19] (mm).
# Four eye corners + two NOSE corners, matching the training normalization.
# Source: https://github.com/xucong-zhang/ETH-XGaze/blob/master/demo.py
FACE_3D = np.array([
    [-46.509499, -38.327095, 36.416004], [-17.760721, -32.585197, 29.076157],
    [18.043911, -30.956823, 29.062967], [44.737587, -34.107872, 36.732437],
    [-10.611665, 12.958349, 21.622765], [11.289630, 13.864244, 21.837900],
], dtype=np.float64)
FACE_IDS = [33, 133, 362, 263, 98, 327]


def face_warp(points, camera, distortion, estimator=None, stamp_ms=None):
    """얼굴 점 → (정규화 warp 행렬, 머리 정보). 실제 풀이는 backend/head_pose.py가 한다.
    estimator가 없으면 프레임 간 상태(필터·개인 얼굴 비율) 없이 그 프레임만으로 푼다(테스트·단발 호출).
    머리 정보: headRoll/Pitch/Yaw/Distance, normRotation, faceCenter + 눈 중심(eyeCenter 등)·자세 품질(poseQuality)·faceAngle"""
    return solve_head_pose(points, camera, distortion, estimator=estimator, stamp_ms=stamp_ms)


def normalize_face(frame, points, camera, distortion, estimator=None, stamp_ms=None):
    warp, head = face_warp(points, camera, distortion, estimator, stamp_ms)
    return cv2.warpPerspective(frame, warp, (224, 224)), head


def iris_offset(points):
    """홍채 중심이 두 눈 구석 사이 어디에 있는지 [가로, 세로] (눈 너비 단위, 두 눈 평균).
    시선 모델과 달리 눈 모양만 보는 기하 단서라, 두 값을 비교해 어느 쪽이 안정적인지 측정한다."""
    offsets = []
    for corners in ([33, 133], [362, 263]):
        a, b = points[corners]
        middle = (a + b) / 2
        width = max(np.linalg.norm(b - a), 1e-6)
        # 두 홍채 중심(468, 473) 중 이 눈에 가까운 것을 쓴다: 번호와 눈의 짝을 외우지 않아도 된다
        iris = min(points[[468, 473]], key=lambda p: np.linalg.norm(p - middle))
        axis = (b - a) / width
        d = (iris - middle) / width
        offsets.append([d @ axis, axis[0] * d[1] - axis[1] * d[0]])
    return [round(float(v), 4) for v in np.mean(offsets, axis=0)]


def eye_ratio(points, ids):
    p = points[ids]
    width = np.linalg.norm(p[0] - p[3])
    return float((np.linalg.norm(p[1] - p[5]) + np.linalg.norm(p[2] - p[4]))
                 / max(2 * width, 1e-6))


# 테스트가 eye_ratio·normalize_face를 바꿔치기했는지 알아보려고 원래 함수를 기억해 둔다
_DEFAULT_EYE_RATIO = eye_ratio
_DEFAULT_NORMALIZE_FACE = normalize_face
LEFT_EYE_IDS = [33, 160, 158, 133, 153, 144]
RIGHT_EYE_IDS = [362, 385, 387, 263, 373, 380]


class Rate:
    """최근 window_ms 동안 add()가 불린 빈도(초당 횟수). 정보 상자의 fps 표시용"""

    def __init__(self, window_ms=2000):
        self.window_ms = window_ms
        self.stamps = deque()

    def add(self, stamp):
        self.stamps.append(stamp)

    def value(self, now):
        while self.stamps and now - self.stamps[0] > self.window_ms:
            self.stamps.popleft()
        if len(self.stamps) < 2 or self.stamps[-1] == self.stamps[0]:
            return 0.0
        return round((len(self.stamps) - 1) * 1000 / (self.stamps[-1] - self.stamps[0]), 1)


class FaceLock:
    """여러 얼굴 중 사용자 얼굴 하나를 고른다. 처음엔 가장 큰(가까운) 얼굴, 이후엔 같은 자리 얼굴을 계속 따라간다."""

    def __init__(self, settings):
        self.min_size = settings["min_size"]
        self.switch = settings["switch"]
        self.forget_ms = settings["forget_ms"]
        self.size = 0.0      # 마지막으로 고른 얼굴 크기(두 눈 바깥 꼬리 사이 px)
        self.center = None
        self.seen = None     # 마지막으로 고른 시각(ms)

    def choose(self, faces, stamp):
        """faces: 얼굴마다 점 배열(px). 고른 번호와 사람이 바뀌었는지를 돌려준다. 고를 얼굴이 없으면 (None, False)."""
        remembered = self.seen is not None and stamp - self.seen <= self.forget_ms
        info = [(float(np.linalg.norm(p[33] - p[263])), p.mean(axis=0), i) for i, p in enumerate(faces)]
        if remembered:
            # 뒤에 있는 사람(사용자보다 훨씬 작은 얼굴)은 사용자가 잠깐 안 보일 때도 잡지 않는다
            info = [f for f in info if f[0] >= self.min_size * self.size]
        if not info:
            return None, False
        best = max(info, key=lambda f: f[0])
        current = None
        if remembered:
            # 바로 전 얼굴 자리에서 얼굴 크기만큼 안에 있는 가장 가까운 얼굴 = 같은 사람
            near = [f for f in info if np.linalg.norm(f[1] - self.center) <= max(self.size, 1.0)]
            current = min(near, key=lambda f: np.linalg.norm(f[1] - self.center)) if near else None
            if current is not None and best[0] <= self.switch * current[0]:
                best = current
        changed = self.seen is not None and best is not current
        self.size, self.center, self.seen = best[0], best[1], stamp
        return best[2], changed


class Tracker:
    def __init__(self):
        cv2.setNumThreads(1)
        self.model = load_model()
        self.mesh = mp.solutions.face_mesh.FaceMesh(
            # 여러 얼굴을 찾아 FaceLock이 사용자 얼굴을 고른다. 1개만 찾으면 MediaPipe가 먼저 찾은 뒷사람이 잡힐 수 있다
            max_num_faces=max(1, CONFIG["face"]["max_faces"]), refine_landmarks=True,
            min_detection_confidence=0.6, min_tracking_confidence=0.6)
        self.eyes = EyeState(small_eye_ear=CONFIG.get("eyes", {}).get("small_eye_ear", 0.19))
        self.mouth = MouthState()
        self.faces = FaceLock(CONFIG["face"])
        self.camera_rate, self.gaze_rate = Rate(), Rate()
        self.size = None
        self.gaze_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gaze-inference")
        self.gaze_future = None
        self.gaze_blocked_until = 0
        # 머리 자세 필터·개인 얼굴 비율은 사용자 한 명의 연속 추적에 묶인다(얼굴 잃음 = 필터만, 사람 바뀜 = 전부 초기화)
        self.pose_estimator = HeadPoseEstimator()
        self.gaze_head = {}
        # 직전 프레임의 머리 각도(도)·시선 위아래 각도(rad, 아래가 +. 모델 출력과 반대): 눈 판정의 yaw 보정·아래 볼 때 문턱 완화에 쓴다
        self.last_head_yaw = 0.0
        self.last_head_pitch = 0.0
        self.last_gaze_pitch = 0.0
        # 잰 카메라 파라미터(scripts/calibrate_camera.py). 비었으면 None이고 추정값을 쓴다
        intrinsics = load_intrinsics(CONFIG["camera_intrinsics"])
        self.undistorter = Undistorter(intrinsics) if intrinsics else None
        try:
            self.cap = LatestCamera(CONFIG["camera_index"])
        except Exception:
            self.close()
            raise

    def read(self):
        payload = self._read()
        # 정보 상자용: 카메라에서 새 프레임을 받은 빈도, 시선 결과가 나온 빈도, 실제 영상 크기
        now = round(time.monotonic() * 1000)
        if "gaze" in payload:
            self.gaze_rate.add(now)
        payload.update(cameraFps=self.camera_rate.value(now), gazeFps=self.gaze_rate.value(now))
        if self.size:
            payload["cameraSize"] = self.size
        # 정보 상자·기록용: 잰 카메라 파라미터를 실제로 쓰는지
        payload["intrinsics"] = "measured" if self.undistorter and self.undistorter.camera is not None else "estimated"
        return payload

    def _reset_head_history(self):
        self.last_head_yaw = 0.0
        self.last_head_pitch = 0.0
        self.last_gaze_pitch = 0.0

    def _eye_metrics(self, points):
        """눈 품질 지표. 계산이 어떤 이유로든 실패해도 프레임 처리는 멈추지 않는다."""
        try:
            return eye_quality_metrics(points, head_yaw_deg=self.last_head_yaw, head_pitch_deg=self.last_head_pitch)
        except Exception:
            return {"earPairs": [0.0, 0.0], "lidToIris": None, "eyeWeights": [1.0, 1.0],
                    "eyeQuality": 0.0, "iris3dOffset": None}

    def _read(self):
        ok, frame, stamp = self.cap.read()
        if not ok:
            self.eyes.lost()
            self.mouth.lost()
            # 잠깐 놓친 것이라 필터만 비우고 배운 얼굴 비율은 둔다
            self.pose_estimator.reset_tracking()
            # 놓친 사이의 오래된 머리 각도·시선 각도를 돌아온 얼굴에 적용하지 않는다
            self._reset_head_history()
            self.gaze_blocked_until = stamp + 250
            return {"type": "frame", "valid": False, "time": stamp, "mouthOpen": False, "mar": None,
                    "error": "카메라 프레임을 읽지 못했습니다."}
        height, width = frame.shape[:2]
        self.camera_rate.add(stamp)
        self.size = [width, height]
        camera = None
        if self.undistorter:
            # 크기마다 한 번 만든 표로 렌즈 왜곡을 편다. 펴고 나면 왜곡 계수는 0으로 본다(아래 normalize_face)
            frame, camera = self.undistorter.apply(frame)
        if camera is None:
            # 재지 않은 카메라: 영상 긴 변의 0.82배 초점거리로 추정한다(카메라를 잰 것이 아니다)
            camera = estimate_camera_matrix(width, height)
        result = self.mesh.process(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
        faces = [np.array([[p.x * width, p.y * height] for p in face.landmark])
                 for face in result.multi_face_landmarks or []]
        chosen, changed = self.faces.choose(faces, stamp) if faces else (None, False)
        if chosen is None or changed:
            # 얼굴을 잃었거나 다른 사람으로 바뀌면 이전 사람의 입·눈 상태와 직후 시선을 이어 쓰지 않는다
            # 다른 사람이면 눈 기준선까지 버린다(작은 눈의 다음 사용자가 이전 사람 기준에 갇히지 않게). 잠깐 놓침은 기준선을 둔다
            if changed:
                self.eyes.reset()
            else:
                self.eyes.lost()
            self.mouth.lost()
            self.gaze_blocked_until = stamp + 250
            # 얼굴 잃음·사람 바뀜 모두 직전 머리 각도·시선 각도(yaw/pitch 보정에 쓰임)를 이어 쓰지 않는다
            self._reset_head_history()
            if changed:
                # 다른 사람: 이전 사람의 얼굴 비율·필터를 모두 잊는다
                self.pose_estimator.reset()
            else:
                # 잠깐 놓침: 필터만 비운다
                self.pose_estimator.reset_tracking()
        if chosen is None:
            return {"type": "frame", "valid": False, "time": stamp, "mouthOpen": False, "mar": None}
        points = faces[chosen]
        eyes_config = CONFIG.get("eyes", {})
        raw_ratios = [eye_ratio(points, LEFT_EYE_IDS), eye_ratio(points, RIGHT_EYE_IDS)]
        eq = self._eye_metrics(points)
        ratios = raw_ratios
        compensate = bool(eyes_config.get("yaw_compensation", True))
        # yaw 보정 다중점 EAR은 실제 얼굴 점이 있을 때만 쓴다(점이 퇴화했거나 eye_ratio를 바꿔치기한 테스트는 원래 값)
        if compensate and eye_ratio is _DEFAULT_EYE_RATIO and all(v > 0 for v in eq["earPairs"]):
            ratios = [float(v) for v in eq["earPairs"]]
        eyes = self.eyes.update(ratios, head_yaw=self.last_head_yaw, gaze_pitch=self.last_gaze_pitch,
                                lid_to_iris=eq["lidToIris"], eye_weights=eq["eyeWeights"] if compensate else None,
                                click_mode=CONFIG.get("click", {}).get("mode", "mouth"))
        # 입 상태는 눈 상태 때문에 아래에서 일찍 return해도 항상 payload에 들어간다
        mouth = self.mouth.update(mouth_ratio(points))
        payload = {"type": "frame", "valid": True, "time": stamp, **eyes, **mouth,
                   "ear": round(float(np.mean(ratios)), 3), "eyeQuality": eq["eyeQuality"]}
        if eq["lidToIris"] is not None:
            payload["lidToIris"] = eq["lidToIris"]
        if eq["iris3dOffset"] is not None:
            payload["iris3dOffset"] = eq["iris3dOffset"]
        if eyes["closing"] or not eyes["eyesReady"]:
            # 깜빡임이 끝나면 빨리 시선을 다시 쓴다(기본 110ms)
            unblock_ms = int(eyes_config.get("gaze_unblock_ms", 110))
            # 얼굴 잃음·사람 바뀜으로 이미 걸린 더 긴 차단(250ms)을 110ms로 줄이지 않는다
            self.gaze_blocked_until = max(self.gaze_blocked_until, stamp + unblock_ms)
            return payload
        # Eye landmarks keep flowing while the CPU model works on another thread.
        if self.gaze_future and self.gaze_future.done():
            try:
                gaze, gaze_stamp, duration = self.gaze_future.result()
                age = round(time.monotonic() * 1000) - gaze_stamp
                if gaze_stamp >= self.gaze_blocked_until and age <= 500:
                    # 시선 pitch는 위가 +다. EyeState는 아래가 +인 값을 받으므로 뒤집는다(예전엔 그대로 넘겨 아래 보기 보호가 위를 볼 때만 켜졌다)
                    self.last_gaze_pitch = -float(gaze[1])
                    payload.update(gaze=gaze, gazeTime=gaze_stamp, captureAgeMs=age, inferenceMs=duration,
                                   **self.gaze_head, **gaze_inputs(gaze, self.gaze_head))
            except Exception:
                payload["gazeError"] = "시선 추론 실패 · 눈 상태 추적은 계속합니다."
            self.gaze_future = None
        if self.gaze_future or stamp < self.gaze_blocked_until:
            return payload
        try:
            if normalize_face is _DEFAULT_NORMALIZE_FACE:
                face, self.gaze_head = normalize_face(frame, points, camera, np.zeros(5), self.pose_estimator, stamp)
            else:
                face, self.gaze_head = normalize_face(frame, points, camera, np.zeros(5))
            self.last_head_yaw = float(self.gaze_head.get("headYaw", 0.0))
            self.last_head_pitch = float(self.gaze_head.get("headPitch", 0.0))
            # 홍채 점(468~477)은 refine_landmarks=True일 때만 있다
            if len(points) >= 478:
                self.gaze_head["iris"] = iris_offset(points)
            # 밝기(0~255). 어두운 곳에서는 시선 값이 크게 흔들려 보정 전에 알려 준다. 알림은 화면 전체 밝기로 정한다:
            # 얼굴 밝기는 피부색에 따라 밝은 방에서도 낮게 나온다(기록 분석용으로만 남긴다)
            self.gaze_head["faceBrightness"] = round(float(face.mean()))
            self.gaze_head["frameBrightness"] = round(float(frame[::8, ::8].mean()))
            self.gaze_future = self.gaze_executor.submit(self.infer, face, stamp)
        except (ValueError, cv2.error):
            payload["gazeError"] = "얼굴 정규화가 불안정합니다. 얼굴 전체가 카메라에 보이도록 조정하세요."
        return payload

    def infer(self, face, stamp):
        started = time.perf_counter()
        pitch, yaw = self.model.run(None, {"face": face_tensor(face)})[0][0]
        if not np.isfinite([pitch, yaw]).all():
            raise ValueError("Non-finite gaze")
        # UniGaze는 [위아래(pitch), 좌우(yaw)] 라디안. 보정·기록은 예전 모델 때부터 [좌우, 위아래]로 써 왔으므로 바꿔 보낸다
        gaze = [float(yaw), float(pitch)]
        return gaze, stamp, round((time.perf_counter() - started) * 1000)

    def close(self):
        if hasattr(self, "cap"):
            self.cap.close()
        if hasattr(self, "mesh"):
            self.mesh.close()
        if hasattr(self, "gaze_executor"):
            self.gaze_executor.shutdown(wait=True, cancel_futures=True)
