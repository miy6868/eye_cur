import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import cv2
import numpy as np
from backend.config import CONFIG
from backend.eye_preprocess import eye_quality_metrics
from backend.head_pose import FACE_3D_EXT, FACE_IDS_EXT
from backend.intrinsics import estimate_camera_matrix
from backend.tracker import Rate, Tracker


class AsyncTrackerTests(unittest.TestCase):
    def test_slow_gaze_model_does_not_block_eye_closure_frames(self):
        started, release = threading.Event(), threading.Event()
        class Camera:
            def __init__(self, index): self.stamp = round(time.monotonic() * 1000)
            def read(self):
                self.stamp += 50
                return True, np.zeros((480, 640, 3), dtype=np.uint8), self.stamp
            def close(self): pass
        class Mesh:
            def process(self, image):
                return SimpleNamespace(multi_face_landmarks=[SimpleNamespace(landmark=[SimpleNamespace(x=.5, y=.5)] * 468)])
            def close(self): pass
        class Model:
            def run(self, outputs, inputs):
                started.set(); release.wait(3)
                return [np.zeros((1, 2), dtype=np.float32)]
        tracker = None
        try:
            with patch('backend.tracker.load_model', return_value=Model()), patch('backend.tracker.LatestCamera', Camera), \
                 patch('backend.tracker.mp.solutions.face_mesh.FaceMesh', return_value=Mesh()), \
                 patch('backend.tracker.normalize_face', return_value=(np.zeros((224, 224, 3), dtype=np.uint8), {})), \
                 patch('backend.tracker.eye_ratio', return_value=.3) as ratio:
                tracker = Tracker()
                for _ in range(25): tracker.read()
                self.assertTrue(started.wait(1))
                self.assertFalse(tracker.gaze_future.done())
                ratio.return_value = .17  # 평소(.3)의 0.57: 감는 중(0.60 미만)
                self.assertTrue(tracker.read()['closing'])
                ratio.return_value = .12
                frame = tracker.read()
                self.assertTrue(frame['closed'])
                self.assertNotIn('gaze', frame)
                self.assertFalse(tracker.gaze_future.done())
        finally:
            release.set()
            if tracker: tracker.close()


class RateTests(unittest.TestCase):
    def test_rate_per_second_and_old_stamps_drop(self):
        rate = Rate(2000)
        self.assertEqual(rate.value(0), 0.0)
        for stamp in range(0, 1001, 100):
            rate.add(stamp)
        self.assertEqual(rate.value(1000), 10.0)
        self.assertEqual(rate.value(3000), 0.0)


def synthetic_face(width=640, height=480, shift=0.0, ear=.3):
    """정면을 보는 가짜 얼굴 478점(MediaPipe 순서, 0~1 비율 좌표).
    자세 풀이용 12점은 실제 3D 모델을 투영하고, 눈꺼풀·홍채·입은 눈 구석 사이에 직접 놓는다.
    가운데 눈꺼풀 쌍만 1.3배 벌려서 3쌍 평균 EAR과 2쌍 EAR(eye_ratio)이 서로 다르게 나오게 한다."""
    camera = estimate_camera_matrix(width, height)
    projected, _ = cv2.projectPoints(FACE_3D_EXT, np.zeros(3), np.array([0., 0., 600.]), camera, np.zeros(5))
    projected = projected.reshape(-1, 2) + [shift, 0.0]
    pts = np.tile(projected.mean(axis=0), (478, 1))  # FaceLock이 점 평균으로 얼굴 자리를 보므로 빈 점도 얼굴 가운데에 둔다
    pts[FACE_IDS_EXT] = projected
    eyes = (((33, 133), ((160, 144), (159, 145), (158, 153)), 468),
            ((362, 263), ((385, 380), (386, 374), (387, 373)), 473))
    for (a, b), pairs, iris in eyes:
        left, right = pts[a].copy(), pts[b].copy()
        eye_width = np.linalg.norm(right - left)
        for fraction, scale, (upper, lower) in zip((.3, .5, .7), (1.0, 1.3, 1.0), pairs):
            x = left + (right - left) * fraction
            pts[upper] = x - [0, ear * eye_width * scale / 2]
            pts[lower] = x + [0, ear * eye_width * scale / 2]
        center = (left + right) / 2
        radius = eye_width * .2
        pts[iris] = center
        pts[iris + 1: iris + 5] = center + radius * np.array([[1, 0], [0, -1], [-1, 0], [0, 1]])
    mouth = pts[[13, 14, 61, 291]].mean(axis=0) + [0, 60]
    pts[13], pts[14], pts[61], pts[291] = mouth - [0, 1], mouth + [0, 1], mouth - [20, 0], mouth + [20, 0]
    return [SimpleNamespace(x=float(x) / width, y=float(y) / height) for x, y in pts]


class PoseIntegrationTests(unittest.TestCase):
    """Wave 1 머리 자세·눈 전처리가 Tracker 프레임에 제대로 이어졌는지(진짜 자세 풀이, 가짜 카메라·모델·MediaPipe)."""

    def setUp(self):
        outer = self
        self.landmarks = [synthetic_face()]   # 한 프레임에 보일 얼굴 목록. 비우면 얼굴 없음
        self.camera_ok = True

        class Camera:
            def __init__(self, index): self.stamp = round(time.monotonic() * 1000)
            def read(self):
                self.stamp += 50
                if not outer.camera_ok:
                    return False, None, self.stamp
                return True, np.zeros((480, 640, 3), dtype=np.uint8), self.stamp
            def close(self): pass
        class Mesh:
            def process(self, image):
                return SimpleNamespace(multi_face_landmarks=[SimpleNamespace(landmark=face) for face in outer.landmarks] or None)
            def close(self): pass
        class Model:
            def run(self, outputs, inputs): return [np.zeros((1, 2), dtype=np.float32)]
        patches = [patch('backend.tracker.load_model', return_value=Model()), patch('backend.tracker.LatestCamera', Camera),
                   patch('backend.tracker.mp.solutions.face_mesh.FaceMesh', return_value=Mesh()),
                   # 이 PC의 camera_intrinsics.json과 상관없이 추정 카메라 행렬 경로를 쓴다
                   patch('backend.tracker.load_intrinsics', return_value=None)]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        self.tracker = Tracker()
        self.addCleanup(self.tracker.close)

    def read_until_gaze(self, limit=120):
        for _ in range(limit):
            frame = self.tracker.read()
            if 'gaze' in frame:
                return frame
            time.sleep(.005)
        self.fail('시선 결과가 나오지 않았다')

    def test_first_frame_uses_three_pair_ear_and_reports_eye_quality(self):
        frame = self.tracker.read()
        expected = eye_quality_metrics(np.array([[p.x * 640, p.y * 480] for p in self.landmarks[0]]))
        # eye_ratio(2쌍)가 아니라 yaw 보정 3쌍 EAR의 평균이 ear로 나간다
        self.assertAlmostEqual(frame['ear'], round(float(np.mean(expected['earPairs'])), 3), places=3)
        self.assertGreater(frame['ear'], .31)
        self.assertGreater(frame['eyeQuality'], 0)
        self.assertIn('lidToIris', frame)
        self.assertEqual(len(frame['lidToIris']), 2)
        self.assertIn('iris3dOffset', frame)
        for key in ('smallEye', 'blinkTransient', 'eyesReady', 'closing', 'closed'):
            self.assertIn(key, frame)

    def test_yaw_compensation_off_falls_back_to_two_pair_ear(self):
        with patch.dict(CONFIG['eyes'], {'yaw_compensation': False}):
            frame = self.tracker.read()
        self.assertAlmostEqual(frame['ear'], .3, delta=.002)

    def test_gaze_frame_carries_pose_and_eye_plane(self):
        frame = self.read_until_gaze()
        for key in ('eyeCenter', 'leftEyeCenter', 'rightEyeCenter', 'headRotation', 'poseQuality', 'faceAngle',
                    'normRotation', 'faceCenter', 'headRoll', 'headPitch', 'headYaw', 'headDistance',
                    'gazeCamera', 'gazePlane', 'gazeEyePlane', 'iris'):
            self.assertIn(key, frame, key)
        self.assertEqual(len(frame['headRotation']), 9)
        self.assertEqual(len(frame['eyeCenter']), 3)
        self.assertGreater(frame['poseQuality'], .5)
        self.assertEqual(len(frame['gazeEyePlane']), 2)
        self.assertTrue(0 <= frame['faceBrightness'] <= 255)
        self.assertTrue(0 <= frame['frameBrightness'] <= 255)
        # 모델이 [0, 0]을 내면 마지막 시선 위아래 각도도 0
        self.assertEqual(self.tracker.last_gaze_pitch, 0.0)

    def test_looking_down_reaches_eye_state_as_positive_pitch(self):
        # 모델은 아래를 보면 음수 pitch를 낸다. EyeState의 아래 보기 보호는 양수일 때 켜진다(예전엔 부호가 반대라 켜지지 않았다)
        self.tracker.model.run = lambda outputs, inputs: [np.array([[-.3, .1]], dtype=np.float32)]
        frame = self.read_until_gaze()
        self.assertAlmostEqual(frame['gaze'][1], -.3, places=5)
        with patch.object(self.tracker.eyes, 'update', wraps=self.tracker.eyes.update) as update:
            self.tracker.read()
        self.assertAlmostEqual(update.call_args.kwargs['gaze_pitch'], .3, places=5)

    def test_blink_marks_transient_and_blocks_gaze(self):
        self.read_until_gaze()
        self.landmarks = [synthetic_face(ear=.08)]
        frame = self.tracker.read()
        self.assertTrue(frame['blinkTransient'])
        self.assertTrue(frame['closing'] or frame['closed'])
        self.assertNotIn('gaze', frame)
        # 깜빡이는 동안 시선을 막는 시간은 config.toml gaze_unblock_ms(기본 110ms)
        self.assertEqual(self.tracker.gaze_blocked_until, self.tracker.cap.stamp + int(CONFIG['eyes']['gaze_unblock_ms']))

    def test_head_angles_start_at_zero_and_follow_the_pose(self):
        self.assertEqual((self.tracker.last_head_yaw, self.tracker.last_head_pitch), (0.0, 0.0))
        self.read_until_gaze()
        self.assertAlmostEqual(self.tracker.last_head_yaw, 0.0, delta=1.0)
        # 작은 눈 문턱은 config.toml [eyes] small_eye_ear에서 온다
        self.assertEqual(self.tracker.eyes.small_eye_ear, CONFIG['eyes']['small_eye_ear'])

    def test_face_loss_resets_only_tracking_but_person_switch_resets_everything(self):
        estimator = self.tracker.pose_estimator
        self.read_until_gaze()
        with patch.object(estimator, 'reset_tracking', wraps=estimator.reset_tracking) as tracking, \
             patch.object(estimator, 'reset', wraps=estimator.reset) as full:
            self.landmarks = []   # 얼굴이 사라짐
            frame = self.tracker.read()
            self.assertFalse(frame['valid'])
            self.assertEqual((tracking.call_count, full.call_count), (1, 0))
            self.camera_ok = False   # 카메라 읽기 실패
            self.assertFalse(self.tracker.read()['valid'])
            self.assertEqual((tracking.call_count, full.call_count), (2, 0))
            self.camera_ok = True
            self.landmarks = [synthetic_face()]   # 같은 자리에 같은 사람이 돌아옴: 사람이 바뀐 것이 아니다
            self.tracker.read()
            self.assertEqual(full.call_count, 0)
            self.tracker.last_head_yaw = 12.0
            self.tracker.last_gaze_pitch = .3
            self.landmarks = [synthetic_face(shift=250)]   # 한참 옆에 나타난 다른 얼굴
            self.tracker.read()
            self.assertEqual(full.call_count, 1)
            self.assertEqual((self.tracker.last_head_yaw, self.tracker.last_gaze_pitch), (0.0, 0.0))
        self.assertGreater(self.tracker.gaze_blocked_until, self.tracker.cap.stamp)

    def test_person_switch_resets_eye_baseline_so_smaller_eyed_next_person_tracks(self):
        self.read_until_gaze()
        eyes = self.tracker.eyes
        self.assertGreaterEqual(len(eyes.samples[0]), 12)
        with patch.object(eyes, 'reset', wraps=eyes.reset) as reset, patch.object(eyes, 'lost', wraps=eyes.lost) as lost:
            self.landmarks = []   # 잠깐 놓침: 기준선은 둔다
            self.tracker.read()
            self.assertEqual((reset.call_count, lost.call_count), (0, 1))
            self.landmarks = [synthetic_face()]
            self.tracker.read()
            self.landmarks = [synthetic_face(shift=250, ear=.11)]   # 한참 옆에 나타난 눈이 작은 다른 사람
            frame = self.tracker.read()
            self.assertEqual(reset.call_count, 1)
        self.assertFalse(frame['eyesReady'])   # 이전 사람 기준선이 남아 있지 않다
        self.assertLessEqual(len(eyes.samples[0]), 1)
        for _ in range(20):
            frame = self.tracker.read()
        self.assertTrue(frame['eyesReady'])
        self.assertFalse(frame['closed'])
        self.assertFalse(frame['closing'])

    def test_face_loss_resets_head_history_and_keeps_the_longer_gaze_block(self):
        self.read_until_gaze()
        self.tracker.last_head_yaw, self.tracker.last_head_pitch, self.tracker.last_gaze_pitch = 35.0, .35, .3
        self.landmarks = []   # 얼굴 잃음
        frame = self.tracker.read()
        lost_stamp = self.tracker.cap.stamp
        self.assertFalse(frame['valid'])
        self.assertEqual((self.tracker.last_head_yaw, self.tracker.last_head_pitch, self.tracker.last_gaze_pitch),
                         (0.0, 0.0, 0.0))
        self.assertEqual(self.tracker.gaze_blocked_until, lost_stamp + 250)
        # 같은 자리에 눈을 감은 얼굴이 돌아온다: closing 프레임이 250ms 차단을 110ms로 줄이면 안 된다
        self.landmarks = [synthetic_face(ear=.08)]
        frame = self.tracker.read()
        self.assertTrue(frame['valid'])
        self.assertTrue(frame['closing'] or frame['closed'])
        self.assertEqual(self.tracker.cap.stamp, lost_stamp + 50)
        self.assertEqual(self.tracker.gaze_blocked_until, lost_stamp + 250)
        # 카메라 읽기 실패도 머리 이력을 비운다
        self.tracker.last_head_yaw = 20.0
        self.camera_ok = False
        self.tracker.read()
        self.assertEqual(self.tracker.last_head_yaw, 0.0)
        self.assertEqual(self.tracker.gaze_blocked_until, self.tracker.cap.stamp + 250)
