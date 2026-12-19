import os
import unittest
from pathlib import Path

os.environ.setdefault('MPLCONFIGDIR', str(Path(__file__).resolve().parents[1] / '.cache/matplotlib'))
import cv2
import numpy as np
from unittest.mock import patch

from backend.config import CONFIG
from backend.gaze_geometry import gaze_inputs, vector_to_yaw_pitch
from backend.head_pose import HeadPoseEstimator
from backend.tracker import FACE_3D, FACE_IDS, face_tensor, face_warp, iris_offset, normalize_face, thread_count


class NormalizationTests(unittest.TestCase):
    def fixture(self, rvec):
        camera = np.array([[640., 0, 320], [0, 640., 240], [0, 0, 1.]])
        tvec = np.array([15., 5., 620.])
        rvec = np.array(rvec, dtype=np.float64)
        projected, _ = cv2.projectPoints(FACE_3D, rvec, tvec, camera, np.zeros(5))
        points = np.zeros((468, 2))
        points[FACE_IDS] = projected.reshape(-1, 2)
        rotation = cv2.Rodrigues(rvec)[0]
        face = (rotation @ FACE_3D.T).T + tvec
        center = (face[:4].mean(axis=0) + face[4:].mean(axis=0)) / 2
        return points, camera, center

    def test_official_eye_nose_center_maps_to_crop_center(self):
        for pose in ([0, 0, 0], [.08, -.15, .03], [-.1, .12, -.06]):
            points, camera, center = self.fixture(pose)
            warp, _ = face_warp(points, camera, np.zeros(5))
            uv = camera @ center
            out = warp @ (uv / uv[2])
            np.testing.assert_allclose(out[:2] / out[2], [112, 112], atol=.01)

    def test_head_roll_and_distance_are_reported(self):
        # z축으로 0.1rad(약 5.7도) 돌리면 고개를 그만큼 기울인 것
        points, camera, center = self.fixture([0, 0, .1])
        _, head = face_warp(points, camera, np.zeros(5))
        self.assertAlmostEqual(head["headRoll"], 5.7, delta=.1)
        self.assertAlmostEqual(head["headDistance"], np.linalg.norm(center), delta=1)

    def test_head_pitch_and_yaw_are_reported(self):
        # x축으로 돌리면 끄덕임(+ = 아래로 숙임), y축으로 돌리면 좌우 돌림
        points, camera, _ = self.fixture([.1, 0, 0])
        self.assertAlmostEqual(face_warp(points, camera, np.zeros(5))[1]["headPitch"], 5.7, delta=.1)
        points, camera, _ = self.fixture([0, .1, 0])
        self.assertAlmostEqual(face_warp(points, camera, np.zeros(5))[1]["headYaw"], -5.7, delta=.1)

    def test_iris_offset_is_measured_in_eye_widths(self):
        points = np.zeros((478, 2))
        points[[33, 133, 362, 263]] = [[100, 200], [140, 200], [180, 200], [220, 200]]
        # 두 홍채 모두 눈 가운데에서 오른쪽으로 4px(눈 너비 40px의 0.1), 아래로 2px(0.05)
        points[468] = [204, 202]
        points[473] = [124, 202]
        np.testing.assert_allclose(iris_offset(points), [.1, .05])

    def test_mouth_motion_does_not_change_crop(self):
        points, camera, _ = self.fixture([0.02, 0.05, 0])
        before, _ = face_warp(points, camera, np.zeros(5))
        points[[61, 291]] = [[100, 300], [500, 400]]
        np.testing.assert_allclose(face_warp(points, camera, np.zeros(5))[0], before)

    def test_tiny_or_invalid_face_is_rejected(self):
        points, camera, _ = self.fixture([0, 0, 0])
        points[FACE_IDS] = points[FACE_IDS] * .01
        with self.assertRaises(ValueError): face_warp(points, camera, np.zeros(5))


    def test_face_warp_reports_eye_center_pose_quality_and_rotation(self):
        # 6점만 채운 입력(estimator 없음)에서도 눈 중심·자세 품질·얼굴 방향·머리 회전 행렬을 낸다
        points, camera, center = self.fixture([.05, -.1, .02])
        _, head = face_warp(points, camera, np.zeros(5))
        for key in ('eyeCenter', 'leftEyeCenter', 'rightEyeCenter', 'headRotation', 'poseQuality', 'faceAngle',
                    'normRotation', 'faceCenter', 'headRoll', 'headPitch', 'headYaw', 'headDistance'):
            self.assertIn(key, head, key)
        self.assertEqual(len(head['eyeCenter']), 3)
        self.assertEqual(len(head['headRotation']), 9)
        self.assertEqual(len(head['faceAngle']), 2)
        self.assertGreater(head['poseQuality'], .5)
        self.assertLessEqual(head['poseQuality'], 1)
        # 눈 중심은 얼굴 중심보다 카메라에 가깝지 않고(머리 안쪽), 두 눈의 가운데다
        np.testing.assert_allclose(head['eyeCenter'], np.mean([head['leftEyeCenter'], head['rightEyeCenter']], axis=0), atol=.2)
        self.assertAlmostEqual(head['faceAngle'][0], np.degrees(np.arctan2(center[0], center[2])), delta=.1)

    def test_estimator_and_stamp_are_passed_through_and_old_signatures_still_work(self):
        points, camera, _ = self.fixture([.02, .05, 0])
        estimator = HeadPoseEstimator()
        warp, head = face_warp(points, camera, np.zeros(5), estimator, 1000)
        self.assertEqual(warp.shape, (3, 3))
        self.assertIn('eyeCenter', head)
        frame = np.zeros((480, 640, 3), dtype=np.uint8)
        face, head = normalize_face(frame, points, camera, np.zeros(5))   # 예전 4인자 호출
        self.assertEqual(face.shape, (224, 224, 3))
        face, head = normalize_face(frame, points, camera, np.zeros(5), estimator, 1050)
        self.assertEqual(face.shape, (224, 224, 3))
        self.assertIn('poseQuality', head)


if __name__ == '__main__': unittest.main()


class UniGazeInputTests(unittest.TestCase):
    def test_face_tensor_is_rgb_with_imagenet_normalization(self):
        face = np.zeros((224, 224, 3), dtype=np.uint8)
        face[..., 0] = 255  # OpenCV BGR 순서라 0번 채널은 파랑
        tensor = face_tensor(face)
        self.assertEqual(tensor.shape, (1, 3, 224, 224))
        self.assertEqual(tensor.dtype, np.float32)
        # RGB로 바꾸면 파랑은 마지막(2번) 채널: (1 - 0.406) / 0.225
        self.assertAlmostEqual(float(tensor[0, 2, 0, 0]), (1 - .406) / .225, places=5)
        # 빨강 채널은 0이었으므로 (0 - 0.485) / 0.229
        self.assertAlmostEqual(float(tensor[0, 0, 0, 0]), -.485 / .229, places=5)

    def test_thread_count_is_half_the_logical_cores_unless_set(self):
        with patch.dict(CONFIG, {'cpu_threads': 0}):
            with patch('os.cpu_count', return_value=16):
                self.assertEqual(thread_count(), 8)
            with patch('os.cpu_count', return_value=8):
                self.assertEqual(thread_count(), 4)
            # 너무 많이 나누면 서로 CPU를 다퉈서 최대 8개
            with patch('os.cpu_count', return_value=32):
                self.assertEqual(thread_count(), 8)
        with patch.dict(CONFIG, {'cpu_threads': 3}):
            self.assertEqual(thread_count(), 3)


class DenormalizationTests(unittest.TestCase):
    fixture = NormalizationTests.fixture
    def test_plane_point_from_face_warp_ignores_head_pose(self):
        # 카메라 평면의 같은 점(화면 위 한 점 대신)을 보면, 머리 자세가 달라도 gazePlane이 그 점이어야 한다
        target = np.array([-40., 90., 0.])
        for pose in ([0, 0, 0], [.08, -.15, .1], [-.1, .12, -.2]):
            points, camera, center = self.fixture(pose)
            _, head = face_warp(points, camera, np.zeros(5))
            rotation = np.array(head["normRotation"]).reshape(3, 3)
            # UniGaze 규약: 벡터는 실제 시선(얼굴→목표)의 반대. 정규화 공간으로 옮겨 [yaw, pitch]로 만든다
            vector = -(target - center); vector /= np.linalg.norm(vector)
            gaze = vector_to_yaw_pitch(rotation @ vector)
            inputs = gaze_inputs(gaze, head)
            np.testing.assert_allclose(inputs["gazePlane"], target[:2], atol=1.5)

    def test_eye_plane_point_uses_eye_center_as_the_gaze_origin(self):
        # 눈 중심에서 같은 카메라 평면 점을 보면 머리 자세가 달라도 gazeEyePlane이 그 점이다
        target = np.array([30., -60., 0.])
        for pose in ([0, 0, 0], [.1, -.15, .1], [-.12, .1, -.2]):
            points, camera, _ = self.fixture(pose)
            _, head = face_warp(points, camera, np.zeros(5))
            rotation = np.array(head["normRotation"]).reshape(3, 3)
            vector = -(target - np.array(head["eyeCenter"])); vector /= np.linalg.norm(vector)
            inputs = gaze_inputs(vector_to_yaw_pitch(rotation @ vector), head)
            self.assertIn("gazeEyePlane", inputs)
            np.testing.assert_allclose(inputs["gazeEyePlane"], target[:2], atol=1.5)
            self.assertIn("gazePlane", inputs)

    def test_eye_plane_is_missing_without_eye_center(self):
        points, camera, _ = self.fixture([0, 0, 0])
        _, head = face_warp(points, camera, np.zeros(5))
        del head["eyeCenter"]
        self.assertNotIn("gazeEyePlane", gaze_inputs([0.0, 0.0], head))
